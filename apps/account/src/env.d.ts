/** Build-time settings of the account site (Vite replaces them). Both are public values. */
interface ImportMetaEnv {
  readonly VITE_CLERK_PUBLISHABLE_KEY?: string;
  readonly VITE_CONVEX_URL?: string;
}
interface ImportMeta { readonly env: ImportMetaEnv }
