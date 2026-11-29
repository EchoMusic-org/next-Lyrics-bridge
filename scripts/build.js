import * as esbuild from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'

// 打包 src/main.mjs 为 dist/main.mjs（ESM、ES2016、浏览器平台）。
// echo:plugin-sdk 由宿主运行时注册提供，必须保持外部导入，不能打进 bundle。
//
// 注意：宿主 QJSEngine 以 ES2016 解析插件 .mjs，构建目标必须保持 es2016；
// 更高的 target 会保留 `?.`/`??` 等语法导致激活阶段直接语法错误。
await esbuild.build({
  entryPoints: ['src/main.mjs'],
  outfile: 'dist/main.mjs',
  format: 'esm',
  bundle: true,
  platform: 'browser',
  target: 'es2016',
  sourcemap: false,
  minifyWhitespace: true,
  external: ['echo:plugin-sdk'],
})

// esbuild 的 __async 帮助函数（async/await 的 ES2016 降级产物）中，
// fulfilled/rejected 先引用后声明的 var step，step 又先引用后声明的
// fulfilled/rejected。普通 JS 引擎按 var 提升处理没有问题，但宿主 V4 的
// 模块编译按严格词法把所有"先引用后声明"判成错误并拒绝整个模块；
// 这里重排为：step 仅声明在前，fulfilled/rejected 声明在前、赋值在后。
const code = readFileSync('dist/main.mjs', 'utf8')
const emitted =
  'var fulfilled=value=>{try{step(generator.next(value))}catch(e){reject(e)}};' +
  'var rejected=value=>{try{step(generator.throw(value))}catch(e){reject(e)}};' +
  'var step=x=>x.done?resolve(x.value):Promise.resolve(x.value).then(fulfilled,rejected);'
const reordered =
  'var step=void 0;' +
  'var fulfilled=value=>{try{step(generator.next(value))}catch(e){reject(e)}};' +
  'var rejected=value=>{try{step(generator.throw(value))}catch(e){reject(e)}};' +
  'step=x=>x.done?resolve(x.value):Promise.resolve(x.value).then(fulfilled,rejected);'
if (!code.includes(emitted)) {
  throw new Error('未找到 esbuild __async 帮助函数的预期产物，请核对 esbuild 版本')
}
writeFileSync('dist/main.mjs', code.replace(emitted, reordered), 'utf8')
