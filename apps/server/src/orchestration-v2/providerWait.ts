/**
 * Automatic resumes a busy provider's retry time earns in a row. Past the cap the thread waits
 * for the user, so a provider that keeps answering "retry later" cannot loop a thread forever.
 */
export const PROVIDER_BUSY_AUTO_RESUME_LIMIT = 3;
