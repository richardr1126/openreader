# Touchscreen UI audit

Reported after the 5.8 UI refresh: Model & Voice dropdowns do not open on a
Duo touchscreen. Reproduce on actual touch input before changing shared controls.

Add browser regression journeys for phone and desktop-size touch, using taps
rather than mouse clicks. Exercise Model & Voice selects (including changing
and discarding model choices), switch, info tooltip, advanced settings and save;
Library drawer, upload dialog, filter popover/segmented controls and toolbar
select; reader menu, settings select, and Voice panel. Exercise mixed keyboard,
mouse and touch on one session, including the dropdown chevron, outside dismissal
and reopening. Use the selected trigger's aria-controls to scope its popup.

The 5.8.0 and 5.8.1 candidate passed initial touch journeys in Chromium and
WebKit. The expanded candidate suite passed on both engines and installed Chrome.
Physical-device behavior is not yet reproduced; Windows native-touch diagnostic
is tracked separately. Do not treat the test expansion as a product fix.

Richard confirmed the narrow outer display works, the wider inner display
focuses the combobox but never opens it. Touch tests across 390–1024px (including
unfold/re-fold through breakpoints) passed with ordinary taps. A browser touch
activation with compatibility mouse events suppressed reproduces focused-but-closed
Select and Menu in Chromium, WebKit and installed Chrome. Base UI 1.10.0's shared
`useClick` ignores a click after pointerdown even if the mousedown handler never
ran. The pinned pnpm patch tracks whether mousedown handled the activation and
only suppresses its duplicate click; no device or width checks. Remove the patch
when the upstream dependency contains the equivalent fix. Include the patch in
Docker manifest-install layers and Firefox reviewer source archive.

The library footer was also reported: distinct Settings and account buttons,
separate sign-out target, same shared footer variant for guest and desktop
update actions. Coarse pointers get a 44px minimum target. Test both signed-in
phone and wider drawers via real taps with non-overlapping targets; no auth
logic changes. Physical Duo event sequence is not directly observed.
