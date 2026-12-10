// `react-native-gesture-handler` must be imported for its side effects
// before any other gesture-handler symbols are referenced — see
// https://docs.swmansion.com/react-native-gesture-handler/docs/installation.
// The dedicated `GestureHandlerRootView` import on line 7 intentionally
// follows this side-effect import, so the duplicate-import warning is
// expected here.
// eslint-disable-next-line import/no-duplicates
import "react-native-gesture-handler";
import "../global.css";
import "@/lib/query-focus";

import { useEffect, useRef } from "react";
import { Appearance, View, ActivityIndicator, Linking } from "react-native";
// eslint-disable-next-line import/no-duplicates
import { GestureHandlerRootView } from "react-native-gesture-handler";
import {
  SafeAreaProvider,
  initialWindowMetrics,
} from "react-native-safe-area-context";
import { DarkTheme, DefaultTheme, ThemeProvider } from "expo-router/react-navigation";
import { Stack, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import "react-native-reanimated";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  ClerkProvider,
  ClerkLoaded,
  useAuth,
  useClerk,
} from "@clerk/clerk-expo";
import { tokenCache } from "@/lib/token-cache";
import { queryClient } from "@/lib/query-client";
import { setTokenGetter } from "@/lib/api-client";
import {
  attachNotificationTapHandler,
  registerForPushNotifications,
} from "@/lib/notifications";
import { OfflineBanner } from "@/components/offline-banner";
import { useEffectiveColorScheme } from "@/hooks/use-effective-color-scheme";
import { useSettingsPreferences } from "@/features/settings/preferences-store";
import { fetchMembership, MembershipRequestError } from "@/features/auth/api";
import { AuthGateNotice } from "@/features/auth/components/auth-gate-notice";
import { useAuthStore } from "@/features/auth/store";
import { useSignOut } from "@/features/auth/use-sign-out";
import { useMyStaff } from "@/features/profile/hooks";

const clerkPublishableKey = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!;

if (!clerkPublishableKey) {
  throw new Error(
    "Missing EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY. Add it to your .env file."
  );
}

/**
 * Redirects users based on auth state and verifies they have at least
 * one OrganizationMember row before letting them into (tabs). Users
 * without a membership (404) or with a rejected session (401/403) are
 * signed out and bounced back to sign-in with an explanatory error.
 * Network failures and 5xx keep the session and show a retry notice, as
 * does a staff or shift lead account whose Staff row failed to load or
 * hasn't been linked yet.
 *
 * Any role (staff, shift_lead, manager, owner) is accepted — managers
 * and owners may also want to view their schedule or submit time-off
 * from the mobile app. Write-side features stay gated server-side.
 */
function AuthGate({ children }: { children: React.ReactNode }) {
  const { isSignedIn, isLoaded, userId, getToken } = useAuth();
  const { signOut } = useClerk();
  const segments = useSegments();
  const router = useRouter();
  const setMembership = useAuthStore((s) => s.setMembership);
  const clearMembership = useAuthStore((s) => s.clearMembership);
  const setPendingSignInError = useAuthStore((s) => s.setPendingSignInError);

  useEffect(() => {
    if (isLoaded) {
      setTokenGetter(getToken);
    }
  }, [isLoaded, getToken]);

  // Wire the notification tap handler once. The closure routes the
  // optional `data.url` from each push payload (e.g. `sous://schedule`)
  // through `Linking.openURL`, which Expo Router subscribes to and
  // turns into the right `router.push(...)` call. Cold-launch taps
  // (notification opened the app from a closed state) are handled by
  // the same listener once the app has hydrated.
  useEffect(() => {
    return attachNotificationTapHandler((url) => {
      if (!url) return;
      Linking.openURL(url).catch((error) => {
        console.warn(
          "[mobile.notifications] failed to open deep link:",
          url,
          error instanceof Error ? error.message : String(error),
        );
      });
    });
  }, []);

  // Whenever Clerk's `userId` flips — null → someone, A → B, or
  // someone → null — every cached query in the TanStack store is
  // owned by the *previous* identity. Dropping the cache forces the
  // next render to refetch with the new JWT so User B never sees
  // User A's "My dropped shifts" or week schedule. Scoping the query
  // keys by userId (done per-screen) is the second line of defence
  // against this, but the cache drop is what guarantees it even for
  // keys we may add later and forget to scope.
  const previousUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!isLoaded) return;
    const previous = previousUserIdRef.current;
    if (previous !== undefined && previous !== userId) {
      queryClient.clear();
      clearMembership();
    }
    previousUserIdRef.current = userId ?? null;
  }, [isLoaded, userId, clearMembership]);

  const membershipQuery = useQuery({
    queryKey: ["auth", "membership"],
    queryFn: () => fetchMembership(getToken),
    enabled: Boolean(isLoaded && isSignedIn),
    retry: 1,
    // Inherit the global 30s staleTime so a `weekStartsOn` change made
    // on the web propagates within roughly half a minute (or instantly
    // on app foreground via `focusManager` in `lib/query-focus.ts`).
    // Membership rows themselves rarely change; the small extra refetch
    // is acceptable and keeps the schedule screen from holding a stale
    // anchor for up to five minutes after an owner flips the setting.
  });

  // Push registration is identity-scoped, not navigation-scoped:
  // we want to fire it once when a user signs in and re-fire only
  // when the Clerk userId changes (sign-out → sign-in, account
  // switch). Living in its own effect — separate from the redirect
  // effect, which depends on `segments` — means tab switches don't
  // pointlessly re-POST `/api/me/notifications/devices`.
  //
  // Deps are intentionally narrow: we depend on `userId` (the actual
  // identity key) and `membershipQuery.isSuccess` (the gate that
  // says "we have a JWT and a confirmed membership row"). We do
  // *not* depend on `membershipQuery.data` — that object's
  // reference changes on every background refetch (5-minute
  // staleTime + AppState refocus), which would cause spurious
  // re-registrations on long sessions.
  useEffect(() => {
    if (!isLoaded || !isSignedIn || !userId) return;
    if (!membershipQuery.isSuccess) return;
    void registerForPushNotifications(getToken);
  }, [isLoaded, isSignedIn, userId, membershipQuery.isSuccess, getToken]);

  // Staff record drives the onboarding gate. We only treat the
  // returned DTO as authoritative once membership has been
  // confirmed, so the query implicitly inherits AuthGate's auth
  // sequencing — `useMyStaff` won't fire until `userId` is set,
  // and a 404 (no Staff row at this location) is surfaced as
  // `data === null`.
  //
  // We deliberately don't filter on `membership.role`: managers
  // and shift leads who also work shifts have a Staff row (the
  // schedule generator counts manager coverage as a hard
  // constraint, so this is a common configuration), and they
  // need to complete the wizard just like a pure staff member.
  // Owners without a Staff row fall through naturally because
  // their `useMyStaff` query resolves to `null`.
  const myStaffQuery = useMyStaff();
  const signOutFromNotice = useSignOut();

  // A failed background refetch keeps the last good data, so only a
  // failure with nothing cached blocks the gate. A dropped connection
  // mid-session must not sign anyone out or pull them out of the tabs.
  const membership = membershipQuery.data;
  const membershipError =
    membershipQuery.isError && membership === undefined
      ? membershipQuery.error
      : null;
  const membershipErrorEndsSession =
    membershipError instanceof MembershipRequestError &&
    (membershipError.status === 401 || membershipError.status === 403);
  const isStaffAccount =
    membership?.role === "staff" || membership?.role === "shift_lead";
  const staffLoadFailed =
    myStaffQuery.isError && myStaffQuery.data === undefined;
  // Staff and shift lead accounts are only usable once the webhook has
  // linked their Staff row; until then the tabs would render empty.
  // `data === null` is the 404 result. A failed refetch keeps that
  // cached null and clears `isSuccess`, so the hold must not depend
  // on `isSuccess`. Owners and managers are excluded by
  // `isStaffAccount` and still fall through when their staff row is null.
  const staffUnlinked = isStaffAccount && myStaffQuery.data === null;
  const needsOnboarding =
    myStaffQuery.data != null && myStaffQuery.data.onboardingCompletedAt === null;

  useEffect(() => {
    if (!isLoaded) return;

    // Cast the segment to `string` so we can compare against the
    // new route groups (`(onboarding)`, `invite`). Expo Router's
    // typed segments are codegen-derived and may lag behind the
    // route file system, especially in CI where typegen hasn't
    // been run.
    const topSegment = segments[0] as string | undefined;
    const inAuthGroup = topSegment === "(auth)";
    const inOnboardingGroup = topSegment === "(onboarding)";
    // The /invite route is reachable pre-authentication via a
    // Universal Link. Letting AuthGate redirect from there would
    // turn every invite tap into a sign-in detour and discard the
    // ticket.
    const inInviteRoute = topSegment === "invite";

    if (inInviteRoute) {
      // Hands the screen control over to /invite — no redirects,
      // no clearing of state. Once `signUp.create` activates a
      // session, AuthGate will re-evaluate this effect with
      // `isSignedIn === true` and route into onboarding.
      return;
    }

    if (!isSignedIn) {
      clearMembership();
      if (!inAuthGroup) {
        router.replace("/(auth)/sign-in");
      }
      return;
    }

    if (membershipQuery.isLoading) return;

    if (membership) {
      setMembership(membership);

      // Onboarding gate. Wait for the Staff query to settle
      // before deciding — flashing `/(tabs)` and then redirecting
      // would tear down half the home-tab queries on mount.
      //
      // The gate fires for *any* user with a Staff row that
      // hasn't been onboarded yet, regardless of `membership.role`.
      // Managers who also work shifts (a supported configuration —
      // the scheduler requires manager-level coverage at all
      // times) have a Staff row and must complete the wizard
      // before reaching the tabs. Owners and pure managers
      // without a Staff row resolve to `myStaffQuery.data ===
      // null` and fall through.
      if (myStaffQuery.isLoading) return;

      // Hold here and let the notice offer a retry rather than
      // guessing that onboarding is done.
      if (staffLoadFailed || staffUnlinked) return;

      if (needsOnboarding) {
        if (!inOnboardingGroup) {
          router.replace("/(onboarding)/welcome" as never);
        }
        return;
      }

      // Users without a Staff row (owners / non-scheduled
      // managers) and already-onboarded users fall through to
      // the tabs. The (onboarding) group is only relevant for the
      // wizard itself — bounce out if we somehow ended up there
      // with onboarding already complete (or no Staff row).
      if (inAuthGroup || inOnboardingGroup) {
        router.replace("/(tabs)");
      }
      return;
    }

    if (membership === null) {
      clearMembership();
      setPendingSignInError(
        "This account isn't linked to a location yet. Please contact your manager.",
      );
      void signOut();
      return;
    }

    // Network failures and 5xx keep the session; the notice below
    // offers a retry. Only a rejected session token signs out.
    if (membershipError && membershipErrorEndsSession) {
      clearMembership();
      console.warn("[mobile] AuthGate membership rejected:", membershipError.message);
      setPendingSignInError(
        `Couldn't verify your account: ${membershipError.message}`,
      );
      void signOut();
    }
  }, [
    isLoaded,
    isSignedIn,
    segments,
    router,
    membershipQuery.isLoading,
    membership,
    membershipError,
    membershipErrorEndsSession,
    myStaffQuery.isLoading,
    staffLoadFailed,
    staffUnlinked,
    needsOnboarding,
    setMembership,
    clearMembership,
    setPendingSignInError,
    signOut,
  ]);

  // Whether the post-sign-in destination has been fully resolved AND
  // we're already on it. Mirrors the redirect effect above so the
  // loading overlay stays up until the user is actually on the right
  // route — without this, the moment both queries settle there's a
  // frame where `(tabs)` paints (mounting home queries / empty cards)
  // before the redirect effect runs, which read as a "blank home
  // flash" on a fresh staff login.
  const routingSettled = (() => {
    if (!isLoaded) return false;
    const top = segments[0] as string | undefined;
    // The invite screen owns its own routing pre-authentication.
    if (top === "invite") return true;
    if (!isSignedIn) return true;
    if (membershipQuery.isLoading) return false;
    // A rejected session and a missing membership both lead to a
    // forced sign-out; keep the overlay up through that transition.
    // Other errors are covered by the notice instead.
    if (membershipError) return false;
    if (membership === null) return false;
    if (membership) {
      if (myStaffQuery.isLoading) return false;
      if (needsOnboarding) {
        // Settled only once we're inside the wizard group.
        return top === "(onboarding)";
      }
      // Onboarded users (and users with no Staff row) are only
      // bounced out of the auth / onboarding groups. Anywhere else
      // (tabs, settings, profile, announcements) is a legitimate
      // destination and should not be covered by the overlay.
      return top !== "(auth)" && top !== "(onboarding)";
    }
    return false;
  })();

  const notice = (() => {
    if (!isLoaded || !isSignedIn) return null;
    if ((segments[0] as string | undefined) === "invite") return null;
    if (membershipError && !membershipErrorEndsSession) {
      return {
        title: "We couldn't verify your account",
        message: "Check your connection and try again. You're still signed in.",
        onRetry: () => void membershipQuery.refetch(),
        retrying: membershipQuery.isFetching,
      };
    }
    if (!membership || myStaffQuery.isLoading) return null;
    if (staffLoadFailed) {
      return {
        title: "We couldn't load your profile",
        message: "Check your connection and try again. You're still signed in.",
        onRetry: () => void myStaffQuery.refetch(),
        retrying: myStaffQuery.isFetching,
      };
    }
    if (staffUnlinked) {
      return {
        title: "Your account is almost ready",
        message:
          "Your sign-in isn't linked to a staff profile at this location yet. " +
          "This usually takes a moment after accepting an invite. If it " +
          "persists, ask your manager to check your invite.",
        onRetry: () => void myStaffQuery.refetch(),
        retrying: myStaffQuery.isFetching,
      };
    }
    return null;
  })();

  const showLoadingOverlay =
    isLoaded && isSignedIn && !routingSettled && notice === null;

  return (
    <>
      {children}
      {notice ? (
        <AuthGateNotice
          title={notice.title}
          message={notice.message}
          onRetry={notice.onRetry}
          retrying={notice.retrying}
          onSignOut={() => void signOutFromNotice()}
        />
      ) : null}
      {showLoadingOverlay ? (
        // Opaque (not translucent): fully hides whatever group Expo
        // Router mounted underneath while we settle the destination,
        // so the user sees a clean loading screen instead of a
        // half-rendered home tab.
        <View
          pointerEvents="auto"
          className="bg-background"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ActivityIndicator size="large" />
        </View>
      ) : null}
    </>
  );
}

export default function RootLayout() {
  // Combine the user's persisted theme override with the device's
  // system setting. `useEffectiveColorScheme` returns `"light"` or
  // `"dark"`; feed it into both React Navigation's ThemeProvider and
  // React Native's Appearance API so the latter keeps NativeWind's
  // `prefers-color-scheme` media query in sync with the choice.
  const themePreference = useSettingsPreferences((s) => s.theme);
  const colorScheme = useEffectiveColorScheme();

  useEffect(() => {
    // react-native-web does not implement `Appearance.setColorScheme`, so
    // guard the call to avoid a hard crash on the web target (used by cloud
    // agents to preview the app). On web, NativeWind's `prefers-color-scheme`
    // media query already tracks the system theme, so skipping is safe.
    if (typeof Appearance.setColorScheme !== "function") {
      return;
    }
    // When the user is on "system", clear any override so the OS
    // signal is authoritative. Otherwise, pin Appearance to the
    // explicit choice — this flips NativeWind's media query
    // immediately without a reload.
    if (themePreference === "system") {
      Appearance.setColorScheme("unspecified");
    } else {
      Appearance.setColorScheme(themePreference);
    }
  }, [themePreference]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <ClerkProvider
          tokenCache={tokenCache}
          publishableKey={clerkPublishableKey}
        >
          <ClerkLoaded>
            <QueryClientProvider client={queryClient}>
              <ThemeProvider
                value={colorScheme === "dark" ? DarkTheme : DefaultTheme}
              >
                <AuthGate>
                  <Stack screenOptions={{ headerShown: false }}>
                    <Stack.Screen name="(auth)" />
                    <Stack.Screen name="(tabs)" />
                    <Stack.Screen name="(onboarding)" />
                    <Stack.Screen name="invite" />
                    <Stack.Screen
                      name="profile"
                      options={{ presentation: "card" }}
                    />
                    <Stack.Screen
                      name="settings"
                      options={{ presentation: "card" }}
                    />
                    <Stack.Screen
                      name="announcements/index"
                      options={{ presentation: "card" }}
                    />
                    <Stack.Screen
                      name="announcements/[id]"
                      options={{ presentation: "card" }}
                    />
                  </Stack>
                </AuthGate>
                {/* Global connectivity banner — rendered above the
                    navigator so it overlays every screen. */}
                <OfflineBanner />
                <StatusBar style="auto" />
              </ThemeProvider>
            </QueryClientProvider>
          </ClerkLoaded>
        </ClerkProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
