# macOS release credentials

Tagged macOS releases fail closed unless GitHub Actions can sign them with a
Developer ID Application certificate and submit the resulting disk image to
Apple's notary service. Pull requests continue to build an ad-hoc package for
local verification; that artifact is never published as a release.

Configure these Actions secrets in the `cod-editor/cod` repository:

- `MACOS_DEVELOPER_ID_P12`: base64 of a PKCS#12 export containing one
  **Developer ID Application** certificate and its private key.
- `MACOS_DEVELOPER_ID_P12_PASSWORD`: the export password for that PKCS#12 file.
- `MACOS_NOTARY_PRIVATE_KEY`: base64 of the App Store Connect notary API `.p8`
  private key.
- `MACOS_NOTARY_KEY_ID`: the API key ID.
- `MACOS_NOTARY_ISSUER_ID`: the API issuer ID.

Use a dedicated certificate export and notary key with the narrowest available
release permissions. Never commit either private key or its encoded form. The
workflow imports the certificate into an ephemeral keychain, removes the input
file immediately, deletes the keychain after packaging, and removes the notary
key after submission.

The tag job must show all of these results before its artifact can be published:

1. The application has a hardened Developer ID signature with a stable
   designated requirement and Team ID.
2. Apple accepts the disk image through `notarytool`.
3. `stapler` attaches and validates the notarization ticket.
4. Gatekeeper accepts the stapled disk image.
5. The checksum is generated again after stapling.

Creating the certificate requires the Apple Developer Program account holder.
Create the notary key in App Store Connect and rotate either credential through
repository secrets without changing the workflow.
