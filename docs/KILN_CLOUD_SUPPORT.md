# Kiln Cloud help

The [regular Kiln 0.33.0 download](../README.md#download) is for everyone. The desktop, CLI, local libraries and GitHub workflows including `kiln sync` are free. You don’t need a Cloud account or subscription.

**The hosted pilot is invitation-only.** It runs in development. Use only synthetic, non-sensitive test data. There’s no public signup or payment. Personal, expiring links work. Email-restricted links are disabled and remote requests are paused. You can also [run your own server](KILN_SELF_HOST.md) without a Kiln subscription and cover your own provider costs.

## Getting started

- **Invited to the hosted pilot.** Choose **Connect to Kiln Cloud** on the welcome screen or in the sidebar. Keep Kiln running. If prompted, sign in with your invited Google account through Clerk in your system browser. The browser returns you to Kiln, which connects and shows the account. If it’s the wrong one, choose **Use another account**.
- **Browser can’t return to Kiln.** Use the browser on the computer running Kiln. A return address starting with `http://127.0.0.1` points back to that computer. In Kiln, choose **Open the page again** to retry or **Use a code instead** to start a separate request. If the app closed, reopen it and start again.
- **Kiln shows a code.** This is expected on 0.26.0, on self-managed servers and when you choose the code option. [Check the account and fingerprint](GUIDE.md#link-two-machines), enter the eight-character code in the browser and choose **Approve**. If the account page offers **Continue**, you can resume an unfinished code request in the same tab.
- **Using your own server.** Choose **Machines → Connect to your own server**, verify the operator’s addresses and restart Kiln. A saved server takes priority over the hosted default, including after an update. Check its addresses and choose **Continue in browser** to sign in. To switch back, review **Restore default…**, quit Kiln and reopen it. [Connections have separate keys and settings](KILN_SELF_HOST.md#connect-a-desktop-to-an-existing-server).
- **Access required.** Check that you signed in with the invited account or the account your server operator added. Sign-in alone doesn’t grant access. If access is missing, ask the operator to check the access list.
- **Stuck on “Linking this machine”.** Open Kiln on one of your other machines and check that it’s online. The new one links by itself within a few seconds. If you [require approval for new machines](GUIDE.md#choose-what-each-machine-can-do), choose **Approve…** there when the codes match. Approval is also on after recovering a library or starting a new one. If nothing happens, update Kiln on that machine. Kiln 0.31 and earlier need **Trust…** there and **Confirm…** on the new one. On the first machine, save a recovery key before adding another.
- **Changes from another machine don’t arrive.** Open **Machines → Kiln Cloud → Access to this machine…** on the machine that should receive them. Machines that joined later start at **Can view**. Choose **Can change** or **Can change, ask me first**.
- **A machine you don’t recognize.** Choose **Remove** on the account site, sign out of your account in other browsers, then turn on **Require approval for new machines** in Kiln.
- **Already connected.** Open **Machines → Set up Cloud sync**. [Review your selection](GUIDE.md#set-up-cloud-sync) before **Confirm and sync**, or choose **Later** to keep [manual sync](GUIDE.md#publish-approve-and-sync-here). On a self-managed service, check that the operator has updated the [Convex functions and schema](KILN_CLOUD_SETUP.md#2-convex).
- **No skills on the second machine.** Check the sidebar Cloud status. For new Core skills, review the batch and choose **Sync all machines**. On the destination, check **Machines → Review changes** and confirm the actions. The hosted pilot requires local confirmation for installs, updates and removals. A machine can be assigned a skill while it’s offline.
- **Using manual sync.** Publish an approved test skill from the first machine. On the other, open **Machines → Skills in Kiln Cloud**, choose **Join** if offered, review and approve the exact version, pick a personal location and use **Sync here…**.

## Never send these to support, or to anyone they aren't meant for

Support can diagnose a problem without access to your private data.

- **Share links**, or any part of one. The text after `/share/#` is the key to the skill. Send a link only to the person you made it for, over a channel you trust, and never in an issue or a support request. If one went to the wrong place, revoke it in **Your share links…** and share again.
- **Sign-in and return links**, machine approval codes and email codes for share links. Only enter a code where you requested it.
- **Your recovery key file**, or anything copied out of it.
- **Files from Kiln's private data folder**, especially `cloud/device-….bin` (this machine's keys).
- **Passwords, sign-in or verification codes, session tokens, and card or bank details.**
- **Private skills and readable export files.**

Share the Kiln version, operating system, approximate time, steps and an error label such as `PREVIEW_STALE`. For a machine issue, a fingerprint can help the deployment operator. Check logs and screenshots for private names, paths, credentials, codes and links before sending anything.

## Where to ask

For help with access or a deployment, contact its operator privately. For a problem in Kiln itself, [open an issue](https://github.com/waLLxAck/kiln/issues). Issues are public, so the list above matters twice as much there.

## A machine was lost or stolen

1. On another device, open the account site, sign in and verify it's you.
2. **Remove** the machine. Machines are listed by fingerprint; your linked machines show the same fingerprints in **Machines**. Removing a machine remains available if your access changes.
3. Removal stops Cloud access immediately. It removes that machine's report and permissions. Work already started may finish. Published versions, saved files and installed skills remain. Remaining linked machines renew the library key.
4. On a remaining linked machine, open **Kiln Cloud → Recovery key…**. If prompted, make a fresh recovery file. Verify it is registered before discarding the old one.
5. Revoke any share links you no longer want working (**Settings → Export & recovery → Your share links…**). Links made by the removed machine stop working by themselves.

Before retiring your last linked machine, save a recovery file, wait for Cloud confirmation and export what you need. **Kiln Cloud → Sign out on this machine…** stops access here, tries to delete the local keys and asks the server to remove the machine when authenticated. If removal isn't confirmed, use **Remove** on the account site. Signing out of the website alone leaves machines connected.

If **Retry cleanup** appears, check local file permissions and retry. This only retries local deletion. If Kiln couldn't save the sign-out, restarting might reconnect with the previous permissions. Remove that machine on the account site before restarting. Keep the local library and installed skills in place.

## Lost the recovery key

- **You still have a linked machine.** Use **Kiln Cloud → Recovery key… → Make a new recovery key…** and store the new file offline. Only the newest registered key works.
- **All linked machines are gone.** Remove lost machines on the account site. After the last one is removed the library locks. Add a new machine, check its fingerprint and choose **Allow recovery** on the site. Within ten minutes, use **Choose recovery key…** on that machine. Use the file only in Kiln. If the last key update was incomplete, newer material may be unavailable.
- **No usable file either.** Support can't unlock your library. **Allow a new library…** on the site and **Start over…** on the waiting machine permanently discard the old Cloud library, even if you later find the key. Local libraries, exports and installs survive. You can publish again from a local library with active access.

## Can't get in

- **Can't sign in to the account site.** Use the sign-in page's own recovery for a forgotten password or a lost second factor. Removing machines, recovery and deleting data all ask you to verify again; that can't be skipped. Signing in never unlocks your library by itself: reading it still needs a linked machine or your recovery key.
- **"Kiln Cloud didn't accept this machine's keys"** or **this machine was removed.** Choose **Sign out on this machine…**, then **Add this machine to Kiln Cloud** again. It links to your other machines by itself, or waits for approval if you require it.
- **Kiln Cloud keys are locked.** Unlock the system keyring (Keychain, Windows sign-in, or a Secret Service or KWallet keyring on Linux), then **Try again**. Kiln can't open a device session while its keys are locked.
- **Kiln Cloud keys can't be read**, for example after copying your profile to another user or keyring. **Try again**, or **Forget…** this machine's keys and remove it on the account site; then add it again.
- **Can't connect to Kiln Cloud** because the clock is off by more than 15 minutes. Turn on automatic time, then **Check again**.
- **The machine joined the wrong account.** Kiln shows **Approved for** with that account's masked address. Remove the machine on that account's site, or sign out on the machine, and add it again while signed in to the right account.
- **Kiln won't add the machine** on Linux without a working keyring: it refuses to keep keys in plain text. Set up a Secret Service or KWallet keyring first.
- **Kiln Cloud keys are locked on Hyprland, Sway, i3 or LXQt, though GNOME Keyring is running.** Electron finds no keyring on desktops it doesn't recognise. Since 0.31.4 Kiln uses the Secret Service there by itself. Before 0.31.4 it needed `--password-store=gnome-libsecret` on the command line, and an update's restart left that out: quit Kiln, start it from its launcher, then **Try again**. If you keep your secrets in KWallet instead, put `{ "linuxPasswordStore": "kwallet6" }` in `~/.kiln/desktop-settings.json` and restart Kiln.

## Something went stale

- **Adding a machine took too long.** A request lasts ten minutes. The browser’s return ticket lasts at most two minutes. If either expires or you enter too many wrong codes, start again in Kiln.
- **"Open … again" or `PREVIEW_STALE`.** Reopen the preview and review it again. Guided previews expire after 10 minutes. Manual publishing, review and install previews expire after 15 minutes. A library switch, new version or change to your session can invalidate them sooner.
- **A publication is waiting.** On reconnect Kiln rechecks approval and account access. A lapse or pause may require fresh review. Check **Skills in Kiln Cloud** for the reason, **Try again** or **Drop**. Inspect a **held** revision and its warnings before publishing it yourself. Sign-out drops waiting publications.
- **Copy again isn't offered for a link.** Kiln keeps the link in memory only during the same session and library. If it was lost, revoke it in **Your share links…** and share again.
- **A report has stopped updating.** After guided setup, check **Manage sync**. [Guided reports](KILN_CLOUD_INVENTORY.md#guided-reporting) cover assigned, managed copies in standard personal folders. For manual reporting, review locations and items in **Kiln Cloud → Share this machine's skills…**. A library change or an older choice saved by folder name pauses manual reporting and queues removal of the previous report.

## Requests between machines

The hosted pilot has paused remote requests. These steps apply where the operator allows them.

- **View only.** Sharing an encrypted report grants no permission. On the receiver, verify the other machine, open **Kiln Cloud → Remote requests…**, enable receiving and give that machine an expiring permission. To ask in the opposite direction, set up a separate permission there.
- **No refresh or an expired request.** Both machines need to be connected with access. The receiver must already share a report. Choose its tile on the sender and use **Request inventory refresh**. On the receiver, review the sender and confirm in the system dialog. A refresh respects existing exclusions. A new connection or an expired grant can require a new request.
- **Remote installs blocked.** This is expected. Both clients need signed releases with verified updates. No real signing identities are pinned. Choose **Sync here…** locally. Neither payment nor a grant overrides that check.
- **Skipped or waiting in a test batch.** Each entry needs its own confirmation. Check the exact current revision is approved on the receiver, the personal target is wanted, mapped and permitted, and the copy is empty or unchanged and Kiln-owned. **Cancel waiting** stops pending entries. **Retry failed** opens a new preview. Only a verified install confirms the receiver checked the written files. Rollback stays local.
- **Stop requests.** Turn off receiving even offline. Work already started may finish. Revoke a grant if you don't want it to resume when enabled. Requests can never run arbitrary commands, approve a revision or install unattended.

## A version or draft didn't come in

- **A customization or conflict is waiting.** Use [Compare changes…](GUIDE.md#when-versions-disagree) to keep your copy or merge edits into a draft for review. Other skills can still sync.
- **Keep as draft or Approve here is refused because of your own draft.** Kiln never replaces an unapproved draft. Approve or discard your draft, then **Review…** again.
- **Can't open here yet.** This machine can't verify or decrypt that version. Check trust and fingerprints, then choose **Check again**. A current recovery key can unlock earlier key history. If a version stays unreadable, try a linked machine with the right keys. Keep any local copies.
- **Older state served.** Kiln Cloud answered with something older than this machine already saw, so Kiln offers nothing for that skill. **Check again** later; if it stays, tell whoever runs the deployment.
- **Sync here left a skill alone.** That's on purpose: the reason is next to it, for example **Edited outside Kiln**, **Not installed by Kiln** or not approved here yet. Approve it here, or deal with the copy on the skill's page, then **Sync here** again.
- **Two versions are waiting.** Two machines published at about the same time. **Compare versions…**, then **Make current** for the one you want and **Set aside** the other. Nothing was lost.

## Guest links

In the hosted pilot, use **Anyone with the link** and send it privately. The email checks below apply only to services with email delivery enabled.

- **A share link won't save.** Use **Open** on a connected desktop configured for the link's site, even while signed out. With no matching deployment, check the site with the sender and use the browser. **Save as draft** works once per preview and in the same library. A restricted link needs a new inbox code when reopened. Ask the sender about expired, revoked or unavailable links.
- **No email code.** Check the exact address with the sender and look in spam. The same response is shown for a wrong address. Codes expire after ten minutes. The service briefly processes the address and code, stores keyed checks and queues both encrypted for delivery. The mail provider, Resend, sees the address and code and may retain delivery logs. It gets no link or skill.
- **A link leaked.** Anyone with an unrestricted link can decrypt its separate copy of one skill. Revoke immediately in **Settings → Export & recovery → Your share links…** from a connected, linked machine. Revocation stops new downloads. Recipients keep saved copies.

## Billing

Self-managed and pilot accounts use an access list. There is no checkout. Export before the operator removes access. The subscription rules below apply only where the managed service offers billing. The account site shows status, usage and deadlines. Stripe handles payment and cancellation. Never give support payment credentials.

- **Payment failed.** Initial access requires a confirmed payment. A failed renewal can keep access for up to 16 days after the last paid period unless the subscription ends sooner. Use **Manage subscription** to update payment details.
- **Read-only.** A hold or a confirmed lapse can leave downloads, review, **Sync here**, export, link revocation, machine removal and deletion available. Publishing, new links, reports, preference uploads, remote requests and ordinary enrollment stop. A locked library with no occupied places can add one recovery machine while read access lasts.
- **Cancelling.** A scheduled cancellation keeps access through the paid period. A confirmed end starts a 30-day read-only export window. After the deadline hosted content is eligible for deletion. Check the date on the site or in Machines.
- **Duplicate charge or refund.** Contact the deployment operator privately. Start with the date and amount on the Stripe receipt.

## Export, deletion and limits

- **Keep a copy.** While you still have access, use a connected, linked machine and **Machines → Skills in Kiln Cloud → Export…**. Check excluded or unreadable versions. Use **Save all** for numbered files, check counts and retry incomplete groups under fresh names. Store the readable JSON privately. Use **Settings → Export & recovery → Restore export** once per file. In a fresh library these become unapproved drafts. See [export and restore](KILN_CLOUD_EXPORT.md).
- **Delete now.** **Delete Kiln Cloud data** asks for `DELETE` and fresh verification. Machines lose access immediately. Hosted content is removed in the background. If you have a subscription, **charges may continue until Stripe confirms cancellation.** Check **Manage subscription** and tell the operator if cancellation failed. No automatic refund applies. Sign-in and any payment records remain separate. The deletion receipt expires after 90 days. Backups follow the operator's schedule. Local files, GitHub and previously downloaded guest copies remain.
- **All machine places are used.** Remove a machine you no longer use on the account site. Waiting devices and pending approvals count too.
- **Storage is full.** **Skills in Kiln Cloud** shows how much your published skills use, and share links count toward the account’s storage too. Revoking share links you no longer need frees their space at once. Withdrawing a skill frees nothing. Withdrawn versions, and the last three earlier versions of each skill, stay stored. Older versions are deleted as newer ones push them out of those three. A single published skill can't be deleted yet. **Delete Kiln Cloud data** removes hosted content across the whole account.

## Using Kiln offline

You can edit, approve, install and roll back local work without Cloud. GitHub and agents may need their own connections. Last-known reports can be stale or absent. **Stop sharing** queues report removal. **Stop syncing here** keeps the setting on this machine. Disabling remote requests and signing out locally also work offline. Review, **Sync here**, Cloud export, requests and guest link operations need a connection. Ordinary signed-out use makes no background Cloud calls.

## For whoever runs a deployment

- Never request keys, codes, links or export files. An unrestricted link works for anyone who has it. If someone sends one, leave it unopened and ask them to revoke it.
- The mail provider may retain the recipient address and code for messages it delivers. Restrict access to delivery logs and document the provider’s retention period.
- Check the [server access list](KILN_SELF_HOST.md) and the account’s Clerk identity. Operators can pause uploads, remote requests or adding machines with `operations:pause`. Check `operations:controls` before resuming. Hosted pilot policy keeps remote requests paused.
- Setup, hosting rules and limits are in [KILN_CLOUD_SETUP.md](KILN_CLOUD_SETUP.md). Recovery, guest links and manual sync each have their own document: [KILN_CLOUD_RECOVERY.md](KILN_CLOUD_RECOVERY.md), [KILN_CLOUD_SHARING.md](KILN_CLOUD_SHARING.md), [KILN_CLOUD_SYNC.md](KILN_CLOUD_SYNC.md).
