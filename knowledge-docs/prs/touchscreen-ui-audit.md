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
