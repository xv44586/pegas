import { z } from 'zod';

const bundle = z.string().max(160).regex(/^[\w-]+(?:\.[\w-]+)+$/);
const blocked = ['com.trycua.driver', 'com.pegas', 'com.1password', 'com.agilebits', 'com.bitwarden',
  'com.apple.passwords', 'com.apple.keychainaccess', 'com.apple.systempreferences', 'com.apple.systemsettings',
  'com.apple.securityagent', 'com.apple.securityauthorization', 'com.apple.loginwindow', 'com.apple.tcc'];
const calculator = 'com.apple.calculator';
const controls = new Set(['=', '+', '-', '−', '×', '÷', '.', ',', '%', '±', '+/-', 'clear', 'all clear',
  'equals', 'add', 'subtract', 'multiply', 'divide', 'decimal', 'percent', 'change sign', 'c', 'ac',
  '等于', '加', '减', '乘', '除', '小数点', '百分比', '清除', '全部清除', '更改正负号']);
const token = /^s[a-f\d]{8}:\d{1,5}$/;

export const cuaDescriptions: Readonly<Record<string, string>> = {
  observe_window: 'Read a configured macOS application window. Arguments: {bundleId, windowId?}. Use an explicit windowId when several are listed.',
  press_calculator_button: 'Press a Calculator button from its latest observation. Arguments: {bundleId: "com.apple.calculator", windowId, button}. Observe again to verify.',
  perform_action: 'Perform an accessibility press action on an authorized macOS app window from its latest observation. Arguments: {bundleId, windowId, button}. Observe again to verify.',
};

export const cuaRegistrySchema = z.object({
  apps: z.array(bundle).min(1).max(16),
  blockedBundleIds: z.array(z.string().max(162).regex(/^[\w-]+(?:\.[\w-]+)+(?:\.\*)?$/)).max(64).optional(),
  calculatorButtons: z.boolean().default(false),
  allowActions: z.boolean().default(false),
});

export function normalizeCuaConfig(input: unknown) {
  const parsed = cuaRegistrySchema.safeParse(input);
  if (!parsed.success) return;
  const deny = [...blocked, ...(parsed.data.blockedBundleIds ?? []).map(value => value.toLowerCase().replace(/\.\*$/, ''))];
  const apps = [...new Set(parsed.data.apps)].filter(value => {
    const canonical = value.toLowerCase();
    return !deny.some(root => canonical === root || canonical.startsWith(root + '.'));
  });
  if (!apps.length) return;
  return { apps, calculatorButtons: parsed.data.calculatorButtons && apps.includes(calculator), allowActions: parsed.data.allowActions };
}

export type CuaConfig = NonNullable<ReturnType<typeof normalizeCuaConfig>>;

const windowId = z.number().int().positive().max(0xffffffff);
const view = z.object({ bundleId: bundle, windowId: windowId.optional() }).strict();
const press = z.object({ bundleId: z.literal(calculator), windowId, button: z.string().regex(token) }).strict();
const generalPress = z.object({ bundleId: bundle, windowId, button: z.string().regex(token) }).strict();

export function cuaRequest(config: CuaConfig, tool: string, args: unknown, mayPress: () => boolean) {
  if (tool === 'observe_window') {
    const parsed = view.safeParse(args);
    if (parsed.success && config.apps.includes(parsed.data.bundleId)) return { kind: 'observe' as const, ...parsed.data };
  }
  if (tool === 'press_calculator_button' && config.calculatorButtons && mayPress()) {
    const parsed = press.safeParse(args);
    if (parsed.success) return { kind: 'press' as const, scope: 'calculator' as const, ...parsed.data };
  }
  if (tool === 'perform_action' && config.allowActions && mayPress()) {
    const parsed = generalPress.safeParse(args);
    if (parsed.success && config.apps.includes(parsed.data.bundleId)) return { kind: 'press' as const, scope: 'action' as const, ...parsed.data };
  }
}

export type CuaRequest = NonNullable<ReturnType<typeof cuaRequest>>;

export const windowList = z.object({ windows: z.array(z.object({
  pid: z.number().int().min(2), window_id: windowId, layer: z.number().int(), title: z.string().optional(),
}).passthrough()).max(128) });

const row = z.object({
  role: z.string().max(100), subrole: z.string().max(100).optional(), title: z.string().max(300).optional(),
  description: z.string().max(300).optional(), label: z.string().max(300).optional(),
  element_token: z.string().regex(token).optional(), actions: z.array(z.string()).max(30).optional(),
});
const visibleRoles = new Set(['AXButton', 'AXCheckBox', 'AXHeading', 'AXLink', 'AXMenuItem', 'AXPopUpButton',
  'AXRadioButton', 'AXStaticText', 'AXTab', 'AXWindow']);
const actionableRoles = new Set(['AXButton', 'AXCheckBox', 'AXLink', 'AXMenuItem', 'AXPopUpButton', 'AXRadioButton', 'AXTab']);

export type CuaButtonMode = 'none' | 'calculator' | 'actions';

export const windowSnapshot = z.object({
  pid: z.number().int().min(2), window_id: windowId,
  ui_tree_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  elements: z.array(z.unknown()).max(150).optional(), observations: z.array(z.unknown()).max(150).optional(),
});

export function safeCuaRows(values: unknown[], mode: CuaButtonMode | boolean) {
  const buttonMode: CuaButtonMode = mode === true ? 'calculator' : mode === false ? 'none' : mode;
  const rows: Array<{ role: string; label: string; button?: string }> = [];
  let size = 0;
  for (const value of values) {
    const item = row.safeParse(value);
    if (!item.success) continue;
    const { role, subrole, title, description, label, element_token, actions } = item.data;
    if (!visibleRoles.has(role) || /secure|password|passcode/i.test(subrole ?? '')) continue;
    const calculatorKey = buttonMode !== 'none' && role === 'AXButton' && actions?.includes('AXPress') && label
      && (/^\d$/.test(label) || controls.has(label.trim().toLowerCase())) ? label : undefined;
    const generalAction = buttonMode === 'actions' && actionableRoles.has(role) && actions?.includes('AXPress') && Boolean(element_token);
    const text = title || description || calculatorKey || (generalAction ? label : undefined);
    if (!text) continue;
    const visible = { role, label: text, button: (calculatorKey || generalAction) ? element_token : undefined };
    size += JSON.stringify(visible).length + 1;
    if (size > 10_000) break;
    rows.push(visible);
  }
  return rows;
}

const display = z.object({ role: z.literal('AXStaticText'), subrole: z.string().optional(),
  label: z.string().max(80).optional(), value: z.string().max(80).optional() });

export function calculatorDisplay(rows: unknown[]) {
  return rows.flatMap(value => {
    const parsed = display.safeParse(value);
    if (!parsed.success || parsed.data.subrole) return [];
    const text = (parsed.data.value || parsed.data.label)?.replace(/[\u061c\u200e\u200f]/g, '').trim();
    return text && /^[+\-−]?[\d.,]+(?:[eE][+\-−]?\d+)?$/.test(text) && /\d/.test(text) ? [text] : [];
  });
}
