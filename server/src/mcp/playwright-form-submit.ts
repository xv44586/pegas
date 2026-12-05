import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { BrowserContext, Page } from 'playwright';
import type { RegisteredBrowserForm } from './playwright-form-config.js';
import { fetchPlaywrightPage, postPlaywrightForm } from './playwright-page-policy.js';
import { waitForToolOperation } from './tool-operation.js';
import { scopedBrowserCookies } from './playwright-signed-in-read.js';

export interface BrowserFormProof { session: string; structure: string; desktopGeneration?: string | null }

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const transientKey = randomBytes(32);
const invalid = () => new Error('Authorized form or signed-in session has changed.');

async function inspectForm(page: Page, html: string, form: RegisteredBrowserForm, fields: Record<string, string>) {
  return page.evaluate(({ html, form, fields }) => {
    const document = new DOMParser().parseFromString(html, 'text/html');
    const markers = [...document.querySelectorAll('[id]')].filter(candidate => candidate.id === form.accountMarkerId);
    const account = markers[0]?.textContent?.trim();
    if (markers.length !== 1 || account !== form.accountMarkerText) throw new Error('The registered account marker has changed.');
    const matches = [...document.querySelectorAll('form')].filter(candidate => candidate.id === form.formId);
    const target = matches[0];
    const action = target?.getAttribute('action');
    if (!target || matches.length !== 1 || target.elements.length > 25 || document.querySelector('base') || !action
        || new URL(action, form.page).href !== form.action || target.method !== 'post'
        || target.enctype !== 'application/x-www-form-urlencoded' || (target.target && target.target !== '_self')
        || (target.acceptCharset && target.acceptCharset.toLowerCase() !== 'utf-8')) throw new Error('Form contract changed.');
    const found = new Set<string>();
    const descriptors = [];
    let csrfValue: string | undefined;
    for (const element of Array.from(target.elements)) {
      if (!target.contains(element)) throw new Error('Unsupported form control.');
      if (element instanceof HTMLButtonElement || (element instanceof HTMLInputElement && ['submit', 'reset', 'button'].includes(element.type))) {
        if (element.name || ['formaction', 'formmethod', 'formenctype', 'formtarget', 'formnovalidate'].some(key => element.hasAttribute(key))) {
          throw new Error('Unsupported form button.');
        }
        continue;
      }
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || element.matches(':disabled')) {
        throw new Error('Unsupported form control.');
      }
      const name = element.name;
      const type = element instanceof HTMLTextAreaElement ? 'textarea' : element.type;
      if (!name || found.has(name)) throw new Error('Form field changed.');
      found.add(name);
      if (type === 'hidden' && name === form.csrfField && element.value && element.value.length <= 1024
          && !/[\x00-\x20\x7f]/u.test(element.value)) {
        csrfValue = element.value;
        descriptors.push({ name, type });
        continue;
      }
      if (!Object.hasOwn(fields, name) || element.readOnly || !['text', 'textarea', 'search', 'url', 'email', 'tel'].includes(type)
          || /(?:pass(?:word|code)|secret|otp|token|credit.?card)/iu.test(name)
          || /(?:pass(?:word|code)|one-time-code|cc-)/iu.test(element.autocomplete)) {
        throw new Error('Unsupported form field.');
      }
      const value = fields[name]!;
      if (type !== 'textarea' && value.includes('\n')) throw new Error('A single-line form field has line breaks.');
      element.value = value;
      if (element.value !== value || !element.checkValidity()
          || (element.maxLength >= 0 && value.length > element.maxLength)
          || (element.minLength >= 0 && value && value.length < element.minLength)) throw new Error('Form field is invalid.');
      descriptors.push({ name, type, required: element.required, min: element.minLength, max: element.maxLength,
        pattern: element.getAttribute('pattern'), multiple: element.hasAttribute('multiple') });
    }
    if (!form.fields.every(name => found.has(name)) || (form.csrfField && !csrfValue)) throw new Error('Form fields changed.');
    return { descriptors, account, csrfValue };
  }, { html, form, fields });
}

async function loadForm(context: BrowserContext, form: RegisteredBrowserForm, fields: Record<string, string>, signal: AbortSignal,
  sessionKey: string | Buffer, assertCurrent?: () => void) {
  await context.route('**/*', route => route.abort('blockedbyclient'));
  const restored = context.pages();
  const page = await context.newPage();
  await Promise.all(restored.map(tab => tab.close()));
  assertCurrent?.();
  const entryCookie = await scopedBrowserCookies(context, new URL(form.page));
  const actionCookie = await scopedBrowserCookies(context, new URL(form.action));
  const response = await fetchPlaywrightPage(form.page, new Set([form.page]), signal, {
    credentials: async () => entryCookie.header, redirectLimit: 0, assertCurrent,
  });
  signal.throwIfAborted();
  if (!response.contentType.toLowerCase().startsWith('text/html')) throw invalid();
  const material = await inspectForm(page, response.body.toString('utf8'), form, fields);
  if (!form.authCookies.every(name => actionCookie.cookies.some(cookie => cookie.name === name))) throw invalid();
  const secrets = [...entryCookie.cookies, ...actionCookie.cookies]
    .filter(cookie => form.authCookies.includes(cookie.name)).map(cookie => cookie.value);
  if (material.csrfValue) secrets.push(material.csrfValue);
  if (secrets.some(secret => secret.length < 8)) throw invalid();
  if (Object.values(fields).some(value => secrets.some(secret => value.includes(secret)))) throw invalid();
  const session = createHmac('sha256', sessionKey).update(JSON.stringify([material.account, entryCookie.header, actionCookie.header])).digest('hex');
  return { page, actionCookie: actionCookie.header, csrfValue: material.csrfValue,
    proof: { session, structure: sha256(material.descriptors) } satisfies BrowserFormProof };
}

export async function preparePlaywrightForm(context: BrowserContext, form: RegisteredBrowserForm,
  fields: Record<string, string>, signal: AbortSignal, sessionKey: string | Buffer = transientKey, assertCurrent?: () => void): Promise<BrowserFormProof> {
  const active = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  return (await waitForToolOperation(loadForm(context, form, fields, active, sessionKey, assertCurrent), active)).proof;
}

export async function submitPlaywrightForm(context: BrowserContext, form: RegisteredBrowserForm,
  fields: Record<string, string>, approved: BrowserFormProof, signal: AbortSignal,
  beforeDispatch: () => void, confirmed: (result: string) => void, sessionKey: string | Buffer = transientKey, assertCurrent?: () => void) {
  const submission = new AbortController();
  const active = AbortSignal.any([signal, submission.signal, AbortSignal.timeout(14_000)]);
  const loaded = await waitForToolOperation(loadForm(context, form, fields, active, sessionKey, assertCurrent), active);
  if (loaded.proof.session !== approved.session || loaded.proof.structure !== approved.structure) throw invalid();
  const { page } = loaded;
  const values = form.fields.map(name => [name, fields[name]!] as [string, string]);
  if (form.csrfField && loaded.csrfValue) values.push([form.csrfField, loaded.csrfValue]);
  const expected = new URLSearchParams(values.map(([name, value]) => [name, value.replaceAll('\n', '\r\n')])).toString();
  let resolved!: () => void;
  let rejected!: (error: unknown) => void;
  const result = new Promise<void>((resolve, reject) => { resolved = resolve; rejected = reject; });
  void result.catch(() => {
    // The final await reports this failure. A route can settle before Playwright returns from click.
  });
  let rendered = false;
  let attempted = false;
  let network: Promise<void> | undefined;
  const abort = () => rejected(active.reason);
  active.addEventListener('abort', abort, { once: true });
  try {
    await page.route('**/*', async route => {
      const req = route.request();
      try {
        active.throwIfAborted();
        if (!req.isNavigationRequest() || req.frame() !== page.mainFrame()) return await route.abort('blockedbyclient');
        if (!rendered && req.method() === 'GET' && req.url() === form.page) {
          rendered = true;
          return await route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>Pegas</title><body></body>',
            headers: { 'content-security-policy': `default-src 'none'; base-uri 'none'; form-action ${new URL(form.page).origin}` } });
        }
        if (attempted || req.method() !== 'POST' || req.url() !== form.action) return await route.abort('blockedbyclient');
        attempted = true;
        const body = req.postDataBuffer();
        const headers = req.headers();
        if (headers.origin !== new URL(form.page).origin || headers['content-type'] !== 'application/x-www-form-urlencoded'
          || body?.toString('utf8') !== expected) throw invalid();
        network = postPlaywrightForm(form, body, loaded.actionCookie, active, beforeDispatch).then(status => {
          confirmed(`目标服务已接受表单提交（HTTP ${status}）。`);
        });
        await network;
        resolved();
        await route.fulfill({ status: 200, contentType: 'text/plain', body: 'Submitted' });
      } catch {
        rejected(invalid());
        await route.abort('blockedbyclient').catch(() => {
          // A closed page has already stopped this browser request.
        });
      }
    });
    await page.goto(form.page, { waitUntil: 'domcontentloaded', timeout: 4_000 });
    active.throwIfAborted();
    await waitForToolOperation(page.evaluate(({ action, values }) => {
      const form = document.createElement('form');
      form.method = 'post';
      form.action = action;
      form.acceptCharset = 'UTF-8';
      for (const [name, value] of values) {
        const input = document.createElement('textarea');
        input.name = name;
        input.value = value;
        input.hidden = true;
        form.append(input);
      }
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.textContent = 'Submit registered form';
      form.append(submit);
      document.body.replaceChildren(form);
    }, { action: form.action, values }), active);
    await Promise.all([page.getByRole('button', { name: 'Submit registered form' }).click({ timeout: 5_000, noWaitAfter: true }), result]);
  } finally {
    active.removeEventListener('abort', abort);
    submission.abort();
    // The route reports failures through result. Join the HTTPS request before releasing the browser lease.
    if (network) await Promise.allSettled([network]);
  }
}
