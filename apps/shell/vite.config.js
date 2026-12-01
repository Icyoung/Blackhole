import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {defineConfig} from 'vite';

const absolutePath = path => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig(({mode}) => ({
  root: absolutePath('.'),
  publicDir: absolutePath('./frontend/public'),
  plugins: [{
    name: 'horizon-html',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        const slot = /^<!-- horizon:([\w-]+) -->\n/gm;
        if (mode !== 'horizon') return html.replace(slot, '');
        const [, ...parts] = readFileSync(new URL('../horizon/ui/fragments.html', import.meta.url), 'utf8').split(slot);
        const fragments = new Map();
        for (let i = 0; i < parts.length; i += 2) fragments.set(parts[i], parts[i + 1]);
        return html.replace(slot, (_, name) => {
          if (!fragments.has(name)) throw new Error('Missing Horizon HTML fragment ' + name);
          return fragments.get(name);
        });
      },
    },
  }],
  server: {
    fs: {
      allow: [
        absolutePath('.'),
        absolutePath('../voyager/ui'),
        absolutePath('../../packages/terminal'),
        absolutePath('../../node_modules'),
        ...(mode === 'horizon' ? [absolutePath('../horizon/ui')] : []),
      ],
    },
  },
}));
