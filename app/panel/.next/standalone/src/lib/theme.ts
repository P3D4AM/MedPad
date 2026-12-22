'use client'

/**
 * MedPad theme manager (UI/UX redesign phase 1).
 *
 * Three states — 'light' | 'dark' | 'system' — persisted in localStorage
 * under 'medpad-theme' so the choice survives close/reopen (mission §3.3).
 * 'system' follows prefers-color-scheme LIVE (the listener swaps the class
 * the moment the OS switches). Application is a single class on <html>,
 * which the Tailwind `dark` variant already targets — every component uses
 * CSS-variable tokens, so nothing else needs to know the theme.
 */

export type ThemePref = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'medpad-theme'

export function readThemePref(): ThemePref {
  if (typeof window === 'undefined') return 'system'
  const v = window.localStorage.getItem(STORAGE_KEY)
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system'
}

export function applyThemePref(pref: ThemePref) {
  if (typeof window === 'undefined') return
  const dark =
    pref === 'dark' ||
    (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
  // keep the browser chrome coherent with the panel
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

export function storeThemePref(pref: ThemePref) {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(STORAGE_KEY, pref)
  applyThemePref(pref)
}

/** Boot hook: apply the stored preference ASAP + keep 'system' live. */
export function initTheme() {
  applyThemePref(readThemePref())
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener('change', () => {
    if (readThemePref() === 'system') applyThemePref('system')
  })
}

/** Blocking bootstrap snippet — inlined in layout <head> so the FIRST paint
 *  already carries the right theme (no white flash on dark preference). */
export const THEME_BOOTSTRAP = `(function(){try{var v=localStorage.getItem('${STORAGE_KEY}');var p=(v==='light'||v==='dark'||v==='system')?v:'system';var d=p==='dark'||(p==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');document.documentElement.style.colorScheme=d?'dark':'light';}catch(e){}})();`
