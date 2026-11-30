# Aura Device Master v0.9.2

Fixes and polish for the group membership editor (Issues #10 and #12).

## What changed

- **Fixed disabled "Execute now" for group member add/remove (#10):** The add/remove member preview now shows the protected-target approval checkbox, so the action can be confirmed after the JSON backup. Thanks to @SchmidSP for the report, analysis and patch (PR #11).
- **Sorted device list for adding group members (#12):** Devices are listed alphabetically (locale-aware, natural number order).
- **Search field for adding group members (#12):** A new filter field narrows the device list while typing.

## Permissions

No permissions were added. The extension continues to request only `scripting` and the existing regional Amazon Alexa host permissions. It does not request `tabs` or `activeTab`.

## Install

- [Install from the Chrome Web Store](https://chromewebstore.google.com/detail/aura-device-master/ebfopagpcecfbmodklhlafplpdlohfgc)
- Manual package: `Aura-Device-Master-v0.9.2.zip`

The Chrome Web Store may continue to serve an earlier version until v0.9.2 completes Google's review.