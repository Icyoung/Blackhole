import {pinyinCandidates} from './pinyin.js';
import dictionaryUrl from './assets/pinyin_dict.json?url';

let dictionary;
self.onmessage = async ({data: input}) => {
  try {
    dictionary ??= fetch(dictionaryUrl).then(response => {
      if (!response.ok) throw new Error('Unable to load Pinyin dictionary');
      return response.json();
    });
    self.postMessage({input, candidates: pinyinCandidates(await dictionary, input)});
  } catch {
    self.postMessage({input, candidates: [], unavailable: true});
  }
};
