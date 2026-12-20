import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default defineConfig(
  globalIgnores(['dist/', 'coverage/', '**/.wrangler/']),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: [
      'src/main.tsx', 'src/live-routes.tsx', 'src/route-failure.tsx', 'src/live-expenses.tsx',
      'src/room-entry.tsx', 'src/room-currency.tsx', 'src/ui.tsx', 'src/copy-button.tsx',
      'src/{rooms,expenses,recovery,realtime,notifications}/**/*.{ts,tsx}',
    ],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
)
