# Captures for the linked machines change

- **Before:** 9b8a648 (release/0.31.0), built renderer. **After:** 07edb0e (release/0.32.0), built renderer. Only test files differ between 07edb0e and edea595.
- Electron on Linux (Arch), Xvfb, 1440x911 content unless the file is 1000x621.
- Taken by the desktop specs `cloud-connect.spec.ts`, `cloud-machines.spec.ts` and `cloud-guided-setup.spec.ts`, which answer the app's Kiln Cloud calls with made-up state. The "before" specs got extra screenshot lines, nothing else.
- Machine names, codes, skills and the masked account are made up. The version in the corner comes from the fixture.
- The two "A new machine signs in" captures are at different points of the same spec, so the assignment counts differ.
