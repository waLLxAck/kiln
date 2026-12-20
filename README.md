# Capture notes

- Before: v0.30.0, 21a5ec3f65a3b6a567d0da9d725722a6da8b656f. After: 9b8a6480844393bed5b142a149e291ab060340aa (release/0.31.0).
- Both: the built renderer in Electron 44.2.0 on Linux under a virtual display, light theme, 1440x900, opened from Machines by that version's own tests/desktop/cloud-machines.spec.ts fixture.
- Simulated: the Kiln Cloud state and the reply that opens the window. The skill is made up, with the same text on both sides of each pair. Each version's own mergeSkill split the text.
- The second pair uses what each version finds for a draft made from the current Cloud version: no original before, the Cloud version after. tests/cloud-conflicts.test.ts checks that through the real code.
