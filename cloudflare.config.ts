import { bindings, defineConfig } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }

export default defineConfig({
  worker: {
    name: 'ora-serv',
    compatibilityDate: '2026-12-16',
    entrypoint,
    env: {
      ORACLE_KV: bindings.kv({
        id: 'ffcd36c3e5704eb5aab7b948738525d0',
      }),
    },
  },
})