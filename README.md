# Capture notes

- Before: main at v0.31.2, 39848db6cd49907dead820d295c6b4c735021d74. After: dda613a77ecbf7025c367f41f2207929f8658f8a (fix/flaky-tests).
- Both: the built renderer in Electron 44.2.0 on Linux under a virtual display, 1440x940, with made-up items from the fixtures of tests/desktop/library-navigation.spec.ts and tests/desktop/code-editor.spec.ts.
- The steps are the ones in the two new checks. The timing is forced the same way in both builds, with events sent between React's renders, so the bug shows every time rather than now and then.
- Library: search for "review", clear the box, type `status:approved` and press Enter before the list has caught up. Then a click on empty space closes the suggestions.
- Editor: Edit text, then pick Title with its text selected before the content editor takes the cursor, then type "Release checks".
