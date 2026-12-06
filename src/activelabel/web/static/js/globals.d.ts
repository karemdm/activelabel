/* What the page template puts on `window` (templates/base.html), for the type check. */
interface Window {
  /** The texts of the interface language. */
  I18N?: Record<string, string>;
  /** Values of the page: the locale, and `projectId` on a project page. */
  VL?: { locale?: string; projectId?: number; [key: string]: unknown };
}
