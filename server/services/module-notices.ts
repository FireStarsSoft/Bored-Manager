/**
 * The notice limiter lives in `shared/modules.ts` rather than here, because the
 * module test harness is vendored into every module repository and may only
 * import from `@shared/*` - a module's own tests have to be able to find out
 * that its poller would have raised sixty notices, not one.
 *
 * This file stays as the name the server reaches for.
 */
export { ModuleNotices } from '@shared/modules'
export type { ModuleNoticeEvent as DeliveredNotice } from '@shared/modules'
