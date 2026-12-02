// Lets node:test load the app's .tsx components, so a test can render the
// real one instead of reading its source. JSX is compiled with the TypeScript
// the build already uses, imports written without an extension (the
// bundler's style) are resolved, and a stylesheet loads as an empty module.
// Import it before the first component, after ./dom.ts.
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const isFile = (url: URL) => existsSync(url) && statSync(url).isFile();

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.{1,2}\//.test(specifier) && context.parentURL) {
      for (const ending of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const url = new URL(specifier + ending, context.parentURL);
        if (isFile(url)) return { url: url.href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (!url.endsWith('.tsx')) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
