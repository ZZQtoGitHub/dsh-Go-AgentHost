// Optional hints for the stock model sheet. Project only known uses, never
// the free-form note or route text. The backend owns all choices and IDs.
import { DSH_CHANNEL_PROVIDER, dshChannelModel } from './dsh-channel.js';

const labels = new Map([
  ['coding', '代码'], ['review', '审查'], ['reasoning', '推理'], ['writing', '写作'],
  ['vision', '看图'], ['long-context', '长文'], ['fast', '快速'], ['research', '调研'],
]);
const uses = new Map([...labels].flatMap(([key, label]) => [[key, key], [label, key]]));

export function noteHints(note, primary) {
  if (typeof note !== 'string' || note.length > 500 || /[\r\n]/.test(note)) return [];
  const body = /^@(?:用途|use)\s+(.+)$/.exec(note.trim())?.[1];
  if (!body) return [];
  const hints = [];
  for (const item of body.split(/[;；]/)) {
    const [tag, model = primary, extra] = item.split('=').map(s => s.trim());
    const use = uses.get(tag);
    if (use && model && extra === undefined) hints.push({ use, model });
  }
  return hints;
}

export function modelHints(options, backendId, meta, routes, locale) {
  if (!routes.length && !meta.hints.length) return options;
  const declared = new Set(meta.models), offered = new Set(options.map(option => option.id));
  const hints = new Map();
  const offer = (model, tag) => {
    const use = uses.get(tag);
    if (!use || !declared.has(model) || hints.has(use)) return;
    const id = backendId === 'acp:dsh'
      ? JSON.stringify([DSH_CHANNEL_PROVIDER, dshChannelModel({ models: [model] })]) : model;
    if (offered.has(id)) hints.set(use, id);
  };
  for (const { model, use } of meta.hints) offer(model, use);
  for (const route of routes) {
    if (route.channelId !== meta.id || (route.backendIds.length && !route.backendIds.includes(backendId))) continue;
    for (const tag of route.capabilities) offer(route.model, tag);
  }
  const zh = /^zh/i.test(locale ?? '');
  return options.map(option => {
    const tags = [...hints].filter(([, id]) => option.id === id).map(([tag]) => zh ? labels.get(tag) : tag);
    if (!tags.length) return option;
    const title = zh ? `推荐：${tags.join('、')}` : `Suggested: ${tags.join(', ')}`;
    return { ...option, description: [title, option.description].filter(Boolean).join(' · ') };
  });
}
