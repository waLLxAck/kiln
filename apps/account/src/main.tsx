import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ClerkProvider, useAuth } from '@clerk/react';
import { ConvexReactClient } from 'convex/react';
import { ConvexProviderWithClerk } from 'convex/react-clerk';
import { App, NotConfigured } from './App';
import './styles.css';

/**
 * Both values are public: Clerk's publishable key and the Convex deployment URL. A build without them shows how to configure the
 * site instead of pretending to sign anyone in.
 */
const clerkKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY, convexUrl = import.meta.env.VITE_CONVEX_URL;
const root = createRoot(document.getElementById('root')!);
if (!clerkKey || !convexUrl) root.render(<StrictMode><NotConfigured missing={[!clerkKey && 'VITE_CLERK_PUBLISHABLE_KEY', !convexUrl && 'VITE_CONVEX_URL'].filter(Boolean) as string[]} /></StrictMode>);
else {
  const convex = new ConvexReactClient(convexUrl);
  root.render(<StrictMode>
    <ClerkProvider publishableKey={clerkKey} afterSignOutUrl="/">
      <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
        <App convexUrl={convexUrl} />
      </ConvexProviderWithClerk>
    </ClerkProvider>
  </StrictMode>);
}
