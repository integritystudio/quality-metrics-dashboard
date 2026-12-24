import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import react from 'eslint-plugin-react';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import regexp from 'eslint-plugin-regexp';
import tanstackQuery from '@tanstack/eslint-plugin-query';
import eslintReact from '@eslint-react/eslint-plugin';
import stylistic from '@stylistic/eslint-plugin';
import unicorn from 'eslint-plugin-unicorn';
import vitest from '@vitest/eslint-plugin';
import importX from 'eslint-plugin-import-x';
import sonarjs from 'eslint-plugin-sonarjs';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { FIXTURE_MAGIC_NUMBERS_RULE, MAGIC_NUMBERS_OPTIONS, MAGIC_NUMBERS_RULE, localPlugin } from './eslint-rules/no-magic-numbers-ignore-bitwise.mjs';

const SOURCE_FILES = ['src/**/*.{ts,tsx}', 'worker/**/*.ts', 'scripts/**/*.ts'];
const SRC_FILES = ['src/**/*.{ts,tsx}'];

const TEST_FILES = ['src/**/*.test.{ts,tsx}', 'src/__tests__/**/*.{ts,tsx}', 'worker/**/*.test.ts', 'worker/__tests__/**/*.ts', 'scripts/**/*.test.ts', 'scripts/__tests__/**/*.ts'];

// Files that ship nothing: a devDependency import here is correct. Mirrors the
// parent's list, narrowed to the trees this package actually has.
const DEV_DEPENDENCY_FILES = [
  '**/*.test.{ts,tsx}',
  '**/__tests__/**',
  '**/*fixtures*.ts',
  'e2e/**',
  'scripts/**',
  '**/vitest*.ts',
  '**/*.config.*',
];

const noUnusedVarsRule = ['error', {
  argsIgnorePattern: '^_',
  varsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
}];

// Type-safety rules enforced at error level for both src/worker and scripts/.
const typeSafetyRules = {
  '@typescript-eslint/no-unused-vars': noUnusedVarsRule,
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/restrict-template-expressions': ['error', {
    allowNumber: true,
    allowBoolean: true,
    allowNullish: false,
    allowRegExp: false,
    allowNever: false,
    allow: [{ name: ['URLSearchParams', 'URL', 'Error'], from: 'lib' }],
  }],
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/prefer-nullish-coalescing': 'error',
  '@typescript-eslint/prefer-optional-chain': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/prefer-promise-reject-errors': 'error',
  '@typescript-eslint/no-invalid-void-type': 'error',
  '@typescript-eslint/no-shadow': 'error',
  '@typescript-eslint/no-dynamic-delete': 'error',
  // Includes the repo's own @deprecated tags, which otherwise enforce nothing.
  '@typescript-eslint/no-deprecated': 'error',
  '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
  // An un-awaited promise returned inside `try` rejects past its `catch`.
  '@typescript-eslint/return-await': ['error', 'in-try-catch'],
  '@typescript-eslint/no-misused-spread': 'error',
  '@typescript-eslint/array-type': ['error', { default: 'array-simple' }],
  // Parent-parity, all autofixable (DASH-LINT-PARENT-PARITY).
  '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
  // Method shorthand keeps parameters bivariant even under strictFunctionTypes.
  '@typescript-eslint/method-signature-style': ['error', 'property'],
  // A synchronous throw from a non-async Promise-returning function skips `.catch()`.
  '@typescript-eslint/promise-function-async': 'error',
  '@typescript-eslint/dot-notation': 'error',
  '@typescript-eslint/no-unnecessary-type-arguments': 'error',
  // A value-returning callback where void is expected usually means a dropped
  // result: `onClick={() => guard && act()}` returns `false | void`.
  '@typescript-eslint/strict-void-return': 'error',
  '@typescript-eslint/no-extraneous-class': 'error',
  // Separate signatures that a union parameter would state once hide from the
  // reader that the same body serves both.
  '@typescript-eslint/unified-signatures': 'error',
  // From the parent's `strict` preset, which this config does not extend.
  '@typescript-eslint/ban-ts-comment': ['error', { minimumDescriptionLength: 10 }],
  '@typescript-eslint/no-useless-constructor': 'error',
  '@typescript-eslint/no-non-null-asserted-nullish-coalescing': 'error',
  '@typescript-eslint/prefer-readonly': 'error',
  '@typescript-eslint/no-useless-default-assignment': 'error',
  '@typescript-eslint/prefer-literal-enum-member': 'error',
  'eqeqeq': ['error', 'always', { null: 'ignore' }],
  // Two statements for one module hide half the dependency; a type-only import
  // of a module already imported for values belongs on it as a `type` specifier.
  'no-duplicate-imports': 'error',
  'prefer-template': 'error',
  'object-shorthand': ['error', 'always'],
  'unicorn/throw-new-error': 'error',
  // A bare callback reference silently receives every argument the iterator
  // passes: `xs.map(parseInt)` reads the index as the radix.
  'unicorn/no-array-callback-reference': 'error',
  // `.sort()` whose value is used mutates the receiver, which may be a caller's
  // array; a bare `xs.sort()` statement stays allowed (allowExpressionStatement).
  'unicorn/no-array-sort': 'error',
  'unicorn/prefer-node-protocol': 'error',
  'unicorn/prefer-number-properties': 'error',
  'radix': 'error',
  'no-eval': 'error',
  'no-new-func': 'error',
  // tseslint's eslint-recommended switches this off; the parent turns it back on.
  'no-unreachable': 'error',
  'no-unreachable-loop': 'error',
  'no-param-reassign': ['error', { props: false }],
  'array-callback-return': ['error', { checkForEach: true }],
  'guard-for-in': 'error',
  'no-self-compare': 'error',
  // A loop condition no iteration can change either spins forever or is dead.
  'no-unmodified-loop-condition': 'error',
  'no-constructor-return': 'error',
  // A value returned from a Promise executor is discarded, so a `return`
  // meant as an early exit runs on past it and resolves twice.
  'no-promise-executor-return': 'error',
  'default-case-last': 'error',
  'no-restricted-globals': ['error',
    { name: 'isNaN', message: 'Global isNaN coerces its argument; use Number.isNaN.' },
    { name: 'isFinite', message: 'Global isFinite coerces its argument; use Number.isFinite.' },
    { name: 'event', message: 'Use the handler parameter, not window.event.' },
  ],
  'no-restricted-syntax': ['error',
    {
      selector: "CallExpression[callee.property.name='toFixed'][arguments.0.value=type(number)]",
      message: 'Pass a named precision constant to toFixed, not a numeric literal.',
    },
    {
      selector: "JSXAttribute[name.name='style'] ObjectExpression > Property:matches([key.type='Identifier'], [key.type='Literal'][key.value!=/^--/])",
      message: 'No inline styles: use a CSS class. Only CSS custom properties (--name) may be set through style.',
    },
    {
      selector: "CallExpression[callee.object.name='Math'][callee.property.name=/^(min|max)$/] > SpreadElement.arguments",
      message: 'Math.min/Math.max with a spread argument overflows the stack on large arrays; use d3-array min/max/extent.',
    },
  ],
};

// Relative reach-ins to the parent build output, any plausible depth.
// Package deep-imports (e.g. @xyflow/react/dist/style.css) stay legal.
const parentDistGlobs = ['./dist/**', '../dist/**', '../../dist/**', '../../../dist/**', '../../../../dist/**', '../../../../../dist/**'];

export default tseslint.config(
  // An inline /* eslint rule: … */ that changes nothing is a stale exemption; defaults to off.
  { linterOptions: { reportUnusedInlineConfigs: 'error' } },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  // src/ and worker/ files - uses tsconfig.json
  {
    files: ['src/**/*.{ts,tsx}', 'worker/**/*.ts'],
    plugins: { 'react-hooks': reactHooks, 'react': react, unicorn },
    // 'detect' calls context.getFilename, removed in ESLint 10, so the major is pinned here.
    settings: { react: { version: '19' } },
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...typeSafetyRules,
      '@typescript-eslint/restrict-plus-operands': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      'react/jsx-no-comment-textnodes': 'error',
      'react/no-array-index-key': 'error',
      'react/no-children-prop': 'error',
      'react/no-danger-with-children': 'error',
      'react/no-unescaped-entities': 'error',
      'react/jsx-key': ['error', { checkFragmentShorthand: true, checkKeyMustBeforeSpread: true, warnOnDuplicates: true }],
      'react/no-unstable-nested-components': ['error', { allowAsProps: false }],
      'react/jsx-no-constructed-context-values': 'error',
      'react/no-object-type-as-default-prop': 'error',
    },
  },
  // Regex safety (polynomial backtracking, unused captures, confusable ranges) everywhere.
  {
    files: SOURCE_FILES,
    plugins: regexp.configs['flat/recommended'].plugins,
    rules: {
      ...regexp.configs['flat/recommended'].rules,
      // Quadratic scans: a quantified prefix retried from every start position.
      'regexp/no-super-linear-move': 'error',
    },
  },
  // TanStack Query hook hygiene (the preset is a one-element array).
  ...tanstackQuery.configs['flat/recommended'].map(config => ({ ...config, files: SRC_FILES })),
  // Type-aware React rules. Rules that eslint-plugin-react or react-hooks already
  // enforce above are switched off here so each finding is reported once.
  {
    files: SRC_FILES,
    plugins: eslintReact.configs['recommended-type-checked'].plugins,
    settings: eslintReact.configs['recommended-type-checked'].settings,
    rules: {
      ...eslintReact.configs['recommended-type-checked'].rules,
      '@eslint-react/rules-of-hooks': 'off',
      '@eslint-react/exhaustive-deps': 'off',
      '@eslint-react/no-missing-key': 'off',
      '@eslint-react/no-array-index-key': 'off',
      '@eslint-react/no-nested-component-definitions': 'off',
      '@eslint-react/jsx-no-children-prop': 'off',
      '@eslint-react/jsx-no-comment-textnodes': 'off',
      '@eslint-react/dom-no-dangerously-set-innerhtml-with-children': 'off',
    },
  },
  // Accessibility of rendered markup; test mocks are not shipped.
  {
    files: ['src/**/*.tsx'],
    ignores: ['src/__tests__/**', 'src/**/*.test.tsx'],
    plugins: jsxA11y.flatConfigs.recommended.plugins,
    rules: jsxA11y.flatConfigs.recommended.rules,
  },
  // src/ only: the browser and API server log through warn/error; scripts and the worker log by design.
  {
    files: SRC_FILES,
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  // src/ and worker/ test files - relax type safety and async patterns
  {
    files: ['src/**/*.test.{ts,tsx}', 'worker/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/require-await': 'warn',
      '@typescript-eslint/no-misused-promises': 'warn',
    },
  },
  // scripts/ files - uses tsconfig.scripts.json
  {
    files: ['scripts/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.scripts.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { unicorn },
    rules: {
      ...typeSafetyRules,
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': ['error', {
        // `foo?.endsWith(x) || foo?.endsWith(y)` is boolean | undefined — a
        // `??` fix would stop at a valid `false` instead of checking the
        // second operand, changing behavior. See isDirectRun guards in
        // scripts/{backtest-degradation,derive-evaluations,judge-evaluations}.ts.
        ignorePrimitives: { boolean: true },
      }],
    },
  },
  // Every test tree, including support modules the src/ test override misses.
  {
    files: TEST_FILES,
    plugins: { vitest },
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'warn',
      // Async stubs stand in for Promise-returning interfaces without awaiting
      // anything, and `new Promise(r => setTimeout(r, ms))` is the sleep idiom.
      // Off in the parent's test block for the same reason.
      '@typescript-eslint/promise-function-async': 'off',
      // `mockImplementation(() => value)` and `act(() => render(...))` return a
      // value into a void slot by construction. Off in the parent's test block too.
      '@typescript-eslint/strict-void-return': 'off',
      'no-promise-executor-return': 'off',
      // A stray `.only` silently skips the rest of the suite.
      'vitest/no-focused-tests': 'error',
      'vitest/no-identical-title': 'error',
      // An expect inside a branch may never execute; the test still passes.
      'vitest/no-conditional-expect': 'error',
      // A `.skip` or `.todo` is a test that passes by not running.
      'vitest/no-disabled-tests': 'error',
      // A test with no assertion passes on any behaviour.
      'vitest/expect-expect': ['error', { assertFunctionNames: ['expect', 'expect*', 'assert', 'assert.*', 'assert*'] }],
      // Vitest's expect takes an optional failure message as its second argument.
      'vitest/valid-expect': ['error', { maxArgs: 2 }],
      // Fixture lookups are `| undefined` only because of noUncheckedIndexedAccess.
      '@typescript-eslint/restrict-template-expressions': ['error', {
        allowNumber: true,
        allowBoolean: true,
        allowNullish: true,
      }],
    },
  },
  // Parent-boundary enforcement (DASH-DIST-IMPORT). The parent
  // observability-toolkit's build output must never be imported by relative
  // dist/ path, and @parent (the sanctioned alias) is confined to the
  // boundary modules so every parent dependency is visible in one place.
  {
    files: SOURCE_FILES,
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          {
            group: parentDistGlobs,
            message: 'Do not import the parent build output by relative path. Use src/api/parent/* (runtime code) or src/types.ts (types); scripts may use @parent directly.',
          },
          {
            group: ['@parent/*'],
            message: '@parent is confined to the boundary modules: src/api/parent/*, src/types.ts, src/lib/otel-attributes.ts, src/lib/score-bands.ts and the re-exports of src/lib/dashboard/ in the parent, listed below (scripts/ excepted).',
          },
        ],
      }],
    },
  },
  // Boundary modules and scripts/: @parent allowed, relative dist/ still banned.
  {
    files: [
      'src/api/parent/**/*.ts',
      'src/types.ts',
      'src/lib/otel-attributes.ts',
      'src/lib/score-bands.ts',
      // Modules that moved to the parent's src/lib/dashboard/; each file here only re-exports its twin.
      'src/api/aggregates/agent-stats.ts',
      'src/api/aggregates/calibration-entry.ts',
      'src/api/aggregates/correlations.ts',
      'src/api/aggregates/coverage.ts',
      'src/api/aggregates/dashboard-summary.ts',
      'src/api/aggregates/evaluation-entries.ts',
      'src/api/aggregates/evaluation-rows.ts',
      'src/api/aggregates/kv-entry.ts',
      'src/api/aggregates/metric-detail.ts',
      'src/api/aggregates/session-entries.ts',
      'src/api/aggregates/trace-entries.ts',
      'src/api/aggregates/trend.ts',
      'src/api/api-constants.ts',
      'src/api/session-detail.ts',
      'src/lib/collections.ts',
      'src/lib/constants.ts',
      'src/lib/evaluation-turn-time.ts',
      'src/lib/hook-attributes.ts',
      'src/lib/http-constants.ts',
      'src/lib/judge-estimate-constants.ts',
      'src/lib/otel-attributes.ts',
      'src/lib/periods.ts',
      'src/lib/query-schemas.ts',
      'src/lib/roles.ts',
      'src/lib/timestamps.ts',
      'src/lib/validation/dashboard-schemas.ts',
      'src/lib/validation/privacy-schemas.ts',
      'src/lib/worker-contract.ts',
      'src/lib/workflow-graph.ts',
      'src/types.ts',
      'src/types/workflow-graph.ts',
      'scripts/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          {
            group: parentDistGlobs,
            message: 'Do not import the parent build output by relative path — use the @parent alias.',
          },
        ],
      }],
    },
  },
  // Formatting: indentation only, matching the parent. Core `indent` is deprecated
  // since ESLint 8.53.0 and removed in 11, so @stylistic is the only option. Error
  // rather than warn so `--fix` keeps it true; the tree was swept when it landed.
  {
    files: SOURCE_FILES,
    plugins: { '@stylistic': stylistic },
    rules: {
      '@stylistic/indent': ['error', 2, { SwitchCase: 1 }],
    },
  },
  // Return types on every non-test `.ts` file, plus the `.tsx` under hooks and lib.
  // Deliberately NOT applied to the other `.tsx` (components, pages, contexts, App,
  // main) — there it would only add `: JSX.Element` plus a `JSX` import to ~120
  // files — nor to the test trees, where the parent runs it at warn and the
  // --max-warnings 0 gate here would make 287 helper and fixture functions errors
  // (DASH-LINT-PARENT-PARITY). The parent applies it tree-wide, at warn.
  {
    files: ['src/**/*.ts', 'worker/**/*.ts', 'scripts/**/*.ts', 'src/hooks/**/*.tsx', 'src/lib/**/*.tsx'],
    ignores: TEST_FILES,
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'error',
    },
  },
  // Complexity controls, at the parent's levels. `warn` there is effectively an
  // error here: `npm run lint` runs under --max-warnings 0 (DASH-LINT-PARENT-PARITY).
  {
    files: SOURCE_FILES,
    rules: {
      'complexity': ['warn', 12],
      'max-depth': ['warn', 4],
      'max-params': ['warn', 4],
      'no-await-in-loop': 'warn',
    },
  },
  // Magic numbers, at the parent's level and options. Test files get the
  // parent's fixture-exempting variant instead: numbers inside a `const`
  // object or array literal are fixture data, everything else is still named.
  {
    files: SOURCE_FILES,
    ignores: TEST_FILES,
    plugins: { local: localPlugin },
    rules: {
      [`local/${MAGIC_NUMBERS_RULE}`]: ['warn', MAGIC_NUMBERS_OPTIONS],
    },
  },
  {
    files: TEST_FILES,
    plugins: { local: localPlugin },
    rules: {
      [`local/${FIXTURE_MAGIC_NUMBERS_RULE}`]: ['warn', MAGIC_NUMBERS_OPTIONS],
    },
  },
  // A literal spelled three times is a name waiting to be given; the third copy
  // is where a rename starts missing one of them. Repeated literals in tests are
  // fixture ids and expected values, and hoisting them would hide what each
  // assertion checks — the parent switches the rule off for its test block, and
  // `ignores` does the same here without depending on block order.
  {
    files: SOURCE_FILES,
    ignores: TEST_FILES,
    plugins: { sonarjs },
    rules: {
      'sonarjs/no-duplicate-string': 'warn',
    },
  },
  // Import graph rules. eslint-plugin-import does not support ESLint 10, so this
  // is its maintained fork, registered under the `import` name to match the parent.
  // The TypeScript resolver maps the `./x.js` specifiers to their `./x.ts` sources;
  // the extensions/parsers settings are load-bearing, because without `.ts` in them
  // the plugin skips every imported TS file, builds no graph, and both rules pass
  // silently. Adds ~1s to a full lint.
  {
    files: SOURCE_FILES,
    plugins: { import: importX },
    settings: {
      'import-x/extensions': importX.flatConfigs.typescript.settings['import-x/extensions'],
      'import-x/parsers': importX.flatConfigs.typescript.settings['import-x/parsers'],
      'import-x/external-module-folders': importX.flatConfigs.typescript.settings['import-x/external-module-folders'],
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: ['tsconfig.json', 'tsconfig.scripts.json'],
          noWarnOnMultipleProjects: true,
        }),
      ],
    },
    rules: {
      // A cycle surfaces at runtime as a TDZ crash that depends on load order,
      // not as a type error. Type-only imports are not edges — they are erased,
      // so they cannot TDZ.
      'import/no-cycle': ['error', { ignoreExternal: true }],
      // A package that resolves only through the parent's node_modules works here
      // and breaks in the standalone CI install, so every import must be declared
      // in this package.json.
      'import/no-extraneous-dependencies': ['error', {
        devDependencies: DEV_DEPENDENCY_FILES,
        // `@parent/*` resolves to `../dist/*`, whose nearest package.json names
        // the parent package, so the rule reports it under that name. The parent
        // build output is reached by alias on purpose and must never become a
        // package.json dependency; the boundary files that may use it are fixed
        // by no-restricted-imports above.
        whitelist: ['observability-toolkit'],
      }],
    },
  },
  // Declaration files augment existing global/module interfaces, and declaration
  // merging only works with `interface` — a `type` alias breaks them.
  {
    files: ['**/*.d.ts'],
    rules: {
      '@typescript-eslint/consistent-type-definitions': 'off',
    },
  },
  {
    ignores: ['dist/', 'node_modules/', 'playwright-report/', 'test-results/', 'scripts/*.js'],
  },
);
