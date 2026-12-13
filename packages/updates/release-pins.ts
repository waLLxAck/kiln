/**
 * Who may publish Kiln, pinned in the source and so in every build (docs/KILN_CLOUD_RELEASE_TRUST.md). A change here is a change
 * to who can ship code that accepts Kiln Cloud remote installs and updates signed builds: review it like a key ceremony.
 *
 * Empty until a release identity exists. While empty, every build refuses remote installs (`remoteWriteTrust`) and signed builds
 * refuse in-app updates: nothing here is ever filled in from the environment, settings or a file outside the build.
 */
import type { ReleasePins } from './release-integrity';

export const RELEASE_PINS: ReleasePins = Object.freeze({
  /**
   * Ed25519 public keys (base64, 32 bytes) whose signatures Kiln accepts on a release manifest and a Linux install manifest
   * (`scripts/release-manifest.ts public-key` prints one from its private key). More than one lets a new key be added a release
   * before the old one is retired.
   */
  manifestKeys: Object.freeze([]) as readonly string[],
  /**
   * Windows: the Authenticode signer certificate's exact subject, as `(Get-AuthenticodeSignature Kiln.exe).SignerCertificate.Subject`
   * prints it (for Azure Trusted Signing, the identity validated for the certificate profile). Null: no Windows release identity.
   */
  windowsPublisher: null as string | null,
  /**
   * Windows, optional: text the signer certificate's issuer must contain (for Azure Trusted Signing, `Microsoft ID Verified CS`),
   * so a certificate with the same subject from another authority is refused. Empty: any issuer Windows trusts.
   */
  windowsIssuer: '' as string,
  /** macOS: the Apple Developer Team ID (ten characters) of the Developer ID Application certificate. Null: no macOS identity. */
  macTeamId: null as string | null,
});
