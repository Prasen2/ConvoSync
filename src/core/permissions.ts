/**
 * Core first-party host origins declared in `public/manifest.json` required for DOM extraction
 * and authenticated background `fetch(..., { credentials: "include" })` across AI CDNs.
 */
export const REQUIRED_ORIGINS: string[] = [
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://*.oaiusercontent.com/*",
  "https://files.oaiusercontent.com/*",
  "https://oaidalleapiprodscus.blob.core.windows.net/*",
  "https://claude.ai/*",
  "https://*.claude.ai/*",
  "https://*.claudeusercontent.com/*",
  "https://*.anthropic.com/*"
];

export const BROAD_IMAGE_ORIGINS: string[] = ["https://*/*"];

export interface HostPermissionResult {
  granted: boolean;
  newlyRequested: boolean;
  error?: string;
}

/**
 * Checks whether all core AI platform and first-party CDN host permissions are currently granted.
 * Always returns `true` on Chrome/Edge where `host_permissions` are granted on install.
 */
export async function hasRequiredHostPermissions(): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains) {
    return true;
  }
  try {
    return await chrome.permissions.contains({ origins: REQUIRED_ORIGINS });
  } catch (error) {
    console.warn("[ConvoSync] Failed to check host permissions", error);
    return false;
  }
}

/**
 * Ensures core first-party host permissions are granted for Firefox MV3.
 * Runs as a no-op on Chrome/Edge where permissions are already granted.
 */
export async function ensureHostPermissions(skipContainsCheck: boolean = false): Promise<HostPermissionResult> {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains || !chrome.permissions?.request) {
    return { granted: true, newlyRequested: false };
  }

  try {
    if (!skipContainsCheck) {
      const alreadyGranted = await chrome.permissions.contains({ origins: REQUIRED_ORIGINS });
      if (alreadyGranted) {
        return { granted: true, newlyRequested: false };
      }
    }

    const granted = await chrome.permissions.request({ origins: REQUIRED_ORIGINS });
    return {
      granted,
      newlyRequested: true,
      ...(granted
        ? {}
        : {
          error:
            "Site permissions were declined. Grant access to ChatGPT, Claude, and their first-party asset CDNs so ConvoSync can extract conversations and attached files."
        })
    };
  } catch (error) {
    return {
      granted: false,
      newlyRequested: true,
      error: error instanceof Error ? error.message : "Unable to request required host permissions."
    };
  }
}

/** Checks whether the optional wildcard HTTPS permission for external web images is granted. */
export async function hasBroadImageHostPermission(): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: BROAD_IMAGE_ORIGINS });
  } catch (error) {
    console.warn("[ConvoSync] Failed to check broad image host permission", error);
    return false;
  }
}

/**
 * Requests the optional wildcard HTTPS host permission from a user gesture so Tier B
 * background fetch can capture external web images (NASA, Wikimedia, Bing, etc.) blocked by CORS.
 */
export async function requestBroadImageHostPermission(skipContainsCheck: boolean = false): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains || !chrome.permissions?.request) {
    return false;
  }
  try {
    if (!skipContainsCheck) {
      const alreadyGranted = await chrome.permissions.contains({ origins: BROAD_IMAGE_ORIGINS });
      if (alreadyGranted) return true;
    }
    return await chrome.permissions.request({ origins: BROAD_IMAGE_ORIGINS });
  } catch (error) {
    console.warn("[ConvoSync] Failed to request broad image host permission", error);
    return false;
  }
}
