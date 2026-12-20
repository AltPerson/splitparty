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
      'src/main.tsx', 'src/participants.tsx', 'src/live-routes.tsx', 'src/route-failure.tsx',
      'src/expenses.tsx', 'src/live-expenses.tsx', 'src/expenses/**/*.{ts,tsx}', 'src/live-calculations.tsx', 'src/rooms/**/*.{ts,tsx}', 'src/room-entry.tsx', 'src/join-preview.tsx', 'src/recovery.tsx',
      'src/RecoveryPrompt.tsx', 'src/recovery-session-status.ts', 'src/use-access-options.ts',
      'src/notification-dialog.ts', 'src/notifications.tsx', 'src/calculations.tsx', 'src/live-settlements.tsx',
      'src/room-currency.tsx', 'src/use-room-sync.tsx', 'src/ui.tsx',
    ],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
)
