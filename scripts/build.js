import * as esbuild from 'esbuild'

// 打包 src/main.mjs 为 dist/main.mjs（ESM、ES2020、浏览器平台）。
// echo:plugin-sdk 由宿主运行时注册提供，必须保持外部导入，不能打进 bundle。
await esbuild.build({
  entryPoints: ['src/main.mjs'],
  outfile: 'dist/main.mjs',
  format: 'esm',
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  sourcemap: false,
  minifyWhitespace: true,
  external: ['echo:plugin-sdk'],
})
