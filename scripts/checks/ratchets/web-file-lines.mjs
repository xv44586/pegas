const WEB_FILE_LINE_LIMIT = 400;

export default {
  name: 'web-file-lines',
  include: ['web/src/**/*.{ts,tsx}'],
  message:
    'web/src files must stay <= 400 lines (docs/architecture.md §8). Split cohesive subcomponents or hooks into dedicated modules.',
  count(text) {
    const lineCount = text.length === 0 ? 0 : text.split('\n').length;
    if (lineCount <= WEB_FILE_LINE_LIMIT) {
      return { count: 0, lines: [] };
    }
    return { count: lineCount, lines: [WEB_FILE_LINE_LIMIT + 1] };
  },
};
