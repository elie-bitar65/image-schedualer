HOLY-X Gateway Scheduler V1
For the ORIGINAL Image Scheduler Render/GitHub/Supabase, not the existing
working Daily Image Scheduler or the authenticated HOLY-X Daily Scheduler.

Source compatibility verified against:
- nrf52toblegateway_hoyiot17095_new_api_4_dailyimage_1hour.ino
- HolyX Gateway Working Version 20 Nov 2026: ApiClient.kt, GatewayManager.kt,
  ConfigResponse.kt and BlePeripheralManager.kt.

INSTALL
1. Back up the original database and repository. Disable Render auto-deploy.
2. In the original Supabase project's SQL Editor run supabase_full_setup.sql
   ONCE. It creates the scheduler tables and functions in one transaction.
   It refuses to run if scheduler_* tables already exist. If you ran the
   earlier upgrade SQL, stop and request an additive migration instead.
   Legacy device_config and other old tables are left untouched, but legacy
   images and schedules are NOT automatically imported into the new site.
3. Original Render service: keep its own SUPABASE_URL and
   SUPABASE_SERVICE_ROLE_KEY. Add ADMIN_USERNAME (admin by default),
   ADMIN_PASSWORD, SESSION_SECRET (random 32+ characters).
   DEVICE_TOKEN_KEY is NOT needed. Do not put credentials in GitHub.
4. Upload server.js, package.json, package-lock.json, public/index.html,
   tests/scheduler.test.js and this README/SQL to the original repository
   root. Build npm ci; start npm start. Manually deploy latest commit.
5. Log in as admin, create a client, then log in as that client.
6. Create a 184 x 88 BW display profile. Use exactly the previous converter
   settings for MSB/LSB, packing, rotation, flips and inversion; firmware
   dimensions alone do not establish pixel orientation. Configure global
   daily schedule and save at least one image for today's date and slot.
7. Under Daily images > Gateway retrieval API, click Enable public retrieval
   and confirm. Copy API URL. It contains the display profile UUID and
   requires neither credentials nor custom headers. Other profiles remain
   configurable but this gateway feed is limited to 184 x 88 BW.
8. Test the URL with PowerShell Invoke-RestMethod. Expected: timeNow HH:mm:ss,
   dateNow yyyy-MM-dd, nonempty sorted schedule, rawByteLength 2024,
   imageBase64 valid and decoding to 2024 bytes. Default timezone Asia/Beirut.
9. Change only String API_URL in the nRF source to the exact copied URL.
   Keep the Android gateway and remaining firmware untouched. Test manually
   with one board. The old Daily Image Scheduler stays online.
10. Gateway activity lists anonymous HTTP requests, not device IDs, and is
    not proof that a display refreshed. Disable public retrieval or disable
    the client to stop new public requests.

SECURITY
Public read-only feed: anyone with the URL may retrieve that profile's
currently selected image and schedule. The UUID selects a display profile,
not an authentication secret. Only use public images. Client/admin sessions,
database credentials and tenant-isolated management remain protected. No
device token, registration, device encryption key or provisioning tool.

CHECKS
npm test passed with an in-memory Supabase substitute. JS syntax and ZIP
verified. Live Supabase SQL, Render and BLE hardware not tested here.
