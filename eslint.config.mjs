// Lint: `npm run lint` (eslint is a dev dependency; the server itself never loads it)
import js from '@eslint/js';
import globals from 'globals';

const rules = {
  ...js.configs.recommended.rules,
  'no-empty': ['warn', { allowEmptyCatch: true }],
  'no-unused-vars': ['warn', { args: 'none' }],
  'no-loop-func': 'warn',
  eqeqeq: ['warn', 'smart'],
  'no-self-compare': 'warn',
  'no-template-curly-in-string': 'warn',
  'no-unmodified-loop-condition': 'warn',
  'no-unreachable-loop': 'warn',
  'no-constant-binary-expression': 'warn',
  'array-callback-return': 'warn',
  'no-promise-executor-return': 'warn'
};

export default [
  { ignores: ['node_modules/**', 'www/**', 'android/**', 'ios/**', 'scripts/devshim/**', 'public/vendor/**'] },
  { files: ['server/**/*.js', 'shared/**/*.js', 'scripts/**/*.js'], languageOptions: { sourceType: 'commonjs', ecmaVersion: 2023, globals: { ...globals.node, ...globals.browser } }, rules },
  { files: ['public/**/*.js'], languageOptions: { sourceType: 'module', ecmaVersion: 2023, globals: { ...globals.browser, io: 'readonly' } }, rules },
  { files: ['public/sw.js', 'public/config.js'], languageOptions: { sourceType: 'script', globals: { ...globals.serviceworker, ...globals.browser } } }
];
