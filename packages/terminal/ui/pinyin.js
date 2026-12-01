export function pinyinCandidates(dictionary, input, limit = 9) {
  if (!/^[a-z]{1,40}$/.test(input)) return [];
  const exact = dictionary._phrases?.[input];
  const candidates = Array.isArray(exact) ? exact.map(text => ({text, consumed: input.length})) : [];
  for (let end = Math.min(input.length, 6); end > 0; end--) {
    const chars = dictionary[input.slice(0, end)];
    if (!Array.isArray(chars)) continue;
    candidates.push(...chars.slice(0, limit).map(text => ({text, consumed: end})));
    break;
  }
  return candidates.filter((candidate, index) =>
    candidates.findIndex(item => item.text === candidate.text) === index).slice(0, limit);
}
