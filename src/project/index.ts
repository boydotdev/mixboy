// MixBoy portable project format (v1) — non-UI foundation.
//
// A dormant, self-contained module for saving and reopening a MixBoy session as
// a safe, portable `.mixboy` ZIP archive. The public Save/Load controls are added
// in a later task; nothing here is wired into `App.tsx` yet.
export * from "./format";
export * from "./archive";
export * from "./capture";
