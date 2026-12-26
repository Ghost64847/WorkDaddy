# WorkBuddy 5.14.1 Windows CDP compatibility

## Background

WorkDaddy connects to the WorkBuddy renderer through a local Chrome DevTools Protocol (CDP) endpoint. Reports for WorkBuddy 5.14.1 describe the production Windows client dropping or not activating the requested debug endpoint. A related report and maintainer discussion are available in [workdaddy-M87 issue 134](https://github.com/M87shaonv/workdaddy-M87/issues/134).

## Compatibility change

- Set `NODE_ENV=development` only in the child environment used to launch an official Windows WorkBuddy profile with a valid CDP port.
- Apply the same scoped environment to the normal launcher and daemon relaunch path.
- Do not persist the setting to the user's or system's Windows environment, and do not modify WorkBuddy's installed files or signature.
- If the verified WorkBuddy process has the expected CDP argument but the port remains unavailable after a 15-second startup grace period, retry one time only when that port is free. The retry is limited to the current WorkBuddy profile and does not apply to environment-mode CDP profiles.

## Scope and considerations

The change is Windows-only and excludes custom targets and non-WorkBuddy profiles. WorkBuddy itself may take a different code path while it sees `NODE_ENV=development`, so login/cache and other development-mode behavior should be checked against the affected client version. CDP is a local debugging interface. Keep the WorkBuddy process and this endpoint under the same trusted Windows user session.

This is a compatibility workaround for the 5.14.1 behavior, not a WorkBuddy-supported integration API. A later WorkBuddy update may require revisiting the gate or the recovery condition.

## Verification

The focused launcher and compatibility tests passed: 76 passed and 1 skipped. The skipped test is the background key-prefetch test, which is explicitly disabled on Windows. The full repository test suite is not fully green in this Windows environment; it includes failures involving Bash/Linux packaging dependencies, symbolic-link permissions, and tests outside this change's scope.

## Rollback

The change is isolated to launch-environment handling and bounded startup recovery. If it causes a regression, revert the compatibility commit or submit a follow-up change that removes or adjusts these paths. Reverting source does not automatically replace an already published binary release.
