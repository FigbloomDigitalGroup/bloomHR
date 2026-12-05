// switches.js: one reading of an on/off setting for the ERP portal's stage 1 switches (PLATFORM_MEMBERS_ENABLED,
// PLATFORM_SETUP_FROM_PROFILE, FIGBLOOM_BAR), so they all behave the same. "on", "true", "yes" and "1" (any case,
// spaces ignored) switch it on; anything else, or not set, is off. The web app reads VITE_FIGBLOOM_BAR the same way
// (src/lib/figbloomBar.ts).
export const switchOn = (value) => /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
