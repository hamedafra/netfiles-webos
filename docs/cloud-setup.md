# Cloud app keys (Google Drive, OneDrive, Dropbox)

Netfiles signs in to cloud services with OAuth. Each service needs an "app"
registered once by whoever builds Netfiles. The IDs below are public client IDs
(no server secret is involved), so they live in `src/server/cloud/keys.js`.
MEGA needs no registration.

## Google Drive

1. Open <https://console.cloud.google.com/> and create a project (e.g. "Netfiles").
2. **APIs & Services → Library** → search **Google Drive API** → **Enable**.
3. **Google Auth Platform → Branding**: app name "Netfiles", your email as support and developer contact.
4. **Audience**: user type **External**, then **Publish app** (status "In production").
   Unverified apps in production show a "Google hasn't verified this app" warning
   that you can pass with *Advanced → Go to Netfiles*; up to 100 users.
   (If you stay in *Testing*, add your account under *Test users*; Google then
   expires the sign-in every 7 days.)
5. **Data Access → Add or remove scopes** → add `https://www.googleapis.com/auth/drive`.
6. **Clients → Create client** → application type **Desktop app** → name "Netfiles TV".
7. Copy the **Client ID** and **Client secret** (Google documents desktop-app
   secrets as not confidential).

Sign-in on the TV: scan the QR code with a phone on the same Wi-Fi, tap *Sign in*,
allow access. Google then opens `http://127.0.0.1:53682/?…` which does not load —
copy that address, paste it into the page and tap *Send to TV*.

## OneDrive (Microsoft)

1. Open <https://entra.microsoft.com/> (or the Azure portal) with your Microsoft account.
2. **App registrations → New registration**: name "Netfiles", supported account types
   **Accounts in any organizational directory and personal Microsoft accounts**,
   no redirect URI → **Register**.
3. **Authentication → Advanced settings → Allow public client flows: Yes** → Save.
4. **API permissions → Add a permission → Microsoft Graph → Delegated**:
   `Files.ReadWrite.All`, `User.Read`, `offline_access`.
5. Copy the **Application (client) ID** from **Overview**.

Sign-in on the TV: the TV shows a code; open `microsoft.com/devicelogin` on a phone
or computer and enter it.

## Dropbox

1. Open <https://www.dropbox.com/developers/apps> → **Create app**.
2. **Scoped access**, **Full Dropbox**, any unique name (e.g. "Netfiles TV <yourname>").
3. **Permissions** tab: tick `account_info.read`, `files.metadata.read`,
   `files.metadata.write`, `files.content.read`, `files.content.write` → **Submit**.
4. **Settings** tab: **Allow public clients (Implicit Grant & PKCE): Allow**.
5. Copy the **App key** (the app secret is not needed).

Apps in *Development* status work for up to 500 users.

Sign-in on the TV: scan the QR code, tap *Sign in*, allow access, copy the code
Dropbox shows, paste it into the page and tap *Send to TV*.

## Putting the keys in

Edit `src/server/cloud/keys.js`, rebuild (`node tools/build.js`) and install.

## Users with their own key (no rebuild)

Anyone can also use their own app key without touching the code — useful for
Google, whose unverified apps are limited to 100 users. In the TV app choose
the service under **Add server**: when the build has no key, or after pressing
**Use my own app key**, the QR code opens a page on the phone that asks for the
key (with the short steps above), then continues with the normal sign-in. The
key is saved with that connection (used for token refresh) and remembered for
the next sign-in; **Settings → Forget my cloud app keys** clears it.
