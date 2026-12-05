import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { playwrightPageUrl } from './playwright-page-policy.js';

const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/u;
const field = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/u).refine(name => name !== '__proto__');
const csrf = z.enum(['_csrf', 'csrf_token', 'csrfmiddlewaretoken', 'authenticity_token', '_token', '__RequestVerificationToken']);
const spec = z.object({
  page: z.string(),
  action: z.string(),
  formId: z.string().regex(identifier),
  accountMarkerId: z.string().regex(identifier),
  accountMarkerText: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  accountLabel: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  fields: z.array(field).min(1).max(16),
  authCookies: z.array(z.string().regex(/^[a-zA-Z0-9_.:-]{1,64}$/u)).min(1).max(8),
  csrfField: csrf.optional(),
  accepted: z.union([z.object({ status: z.union([z.literal(201), z.literal(204)]) }).strict(),
    z.object({ status: z.literal(303), location: z.string() }).strict()]),
}).strict();

export interface RegisteredBrowserForm {
  id: string;
  page: string;
  action: string;
  formId: string;
  accountMarkerId: string;
  accountMarkerText: string;
  accountLabel: string;
  fields: string[];
  authCookies: string[];
  csrfField?: string;
  accepted: { status: 201 | 204 } | { status: 303; location: string };
}

export function browserForms(value: unknown): RegisteredBrowserForm[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value).slice(0, 16).flatMap<RegisteredBrowserForm>(([id, raw]) => {
    const parsed = spec.safeParse(raw);
    if (!identifier.test(id) || !parsed.success) return [];
    const { page, action, fields, csrfField, accepted, formId, accountMarkerId, accountMarkerText, accountLabel, authCookies } = parsed.data;
    const pageUrl = playwrightPageUrl(page);
    const actionUrl = playwrightPageUrl(action);
    if (!pageUrl || !actionUrl || pageUrl.origin !== actionUrl.origin || new Set(fields).size !== fields.length
        || fields.some(name => csrf.safeParse(name).success)) return [];
    const form = { id, page: pageUrl.href, action: actionUrl.href, formId, accountMarkerId, accountMarkerText, accountLabel,
      fields, authCookies: [...new Set(authCookies)], csrfField };
    if (accepted.status !== 303) return [{ ...form, accepted }];
    const location = playwrightPageUrl(accepted.location);
    return location?.origin === pageUrl.origin ? [{ ...form, accepted: { status: 303, location: location.href } }] : [];
  });
}

export function browserFormArgs(form: RegisteredBrowserForm, args: Record<string, unknown>): Record<string, string> {
  if (Object.keys(args).length !== form.fields.length) throw invalidFields();
  return Object.fromEntries(form.fields.map(name => {
    const value = args[name];
    if (!Object.hasOwn(args, name) || typeof value !== 'string' || Buffer.byteLength(value) > 2048 || /[\x00-\x09\x0b-\x1f\x7f]/u.test(value)) {
      throw invalidFields();
    }
    return [name, value];
  }));
}

function invalidFields() {
  return new HttpError(400, 'browser_form_fields_invalid', '请按登记的表单字段提交文本值。');
}
