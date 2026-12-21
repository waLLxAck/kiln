# Capture notes

- Before: main at v0.31.3, 23e6bd0727f4c0ad60299eff420c6d68fc1e08c4. After: 1873812 on t3/fix-linux-kiln-cloud-button (head fb7b875 adds only the version bump).
- Both: the built renderer in Electron 44.2.0 on Arch Linux (Hyprland), window 1200x760, launched with Playwright from each checkout with the same fixture.
- Fixture: an isolated profile and local library, made-up Kiln Cloud origins (quiet-example-123.convex.cloud, account.kiln.example), a stored device key file of random bytes, machine name demo-laptop. `--password-store=basic` stands in for a desktop where Electron finds no keyring, so the stored keys can't be read (state `unavailable`, `stored: true`). Nothing reaches a network.
- Steps: Start with a local library, then open Machines from the sidebar.
- Observed: before, no Kiln Cloud button in the sidebar, and Try again sits at x≈1257, outside the 1200 px window. After, the sidebar shows Kiln Cloud · Keys locked, the reason wraps and Try again is at x≈958.
- The keyring choice itself has no screen; its evidence is the log transcripts in the PR body.
