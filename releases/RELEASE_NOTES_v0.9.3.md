# Aura Device Master v0.9.3

## What changed

- **Groups missing from the inventory are now shown (#13):** Groups that Amazon returns in its group list but omits from the device inventory (for example a new group containing only sensors) were silently hidden. They are now added to the device list as groups, including their members, and can be renamed or edited like any other group.

## Permissions

No permissions were added. The extension continues to request only `scripting` and the existing regional Amazon Alexa host permissions. It does not request `tabs` or `activeTab`.

## Install

- [Install from the Chrome Web Store](https://chromewebstore.google.com/detail/aura-device-master/ebfopagpcecfbmodklhlafplpdlohfgc)
- Manual package: `Aura-Device-Master-v0.9.3.zip`

The Chrome Web Store may continue to serve an earlier version until v0.9.3 completes Google's review.