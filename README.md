# Tesla Energy Meter

A locally stored trip meter for a Tesla Model Y. The iPhone instrument-cluster dashboard shows estimated electricity cost alongside two circular power dials for discharge and recovery, battery state-of-charge indicator, energy, distance, regeneration and a gasoline comparison. The app runs from static files on GitHub Pages. It uses React, TypeScript, Vite, browser Fetch and IndexedDB.

- [Open the app](https://brg2.github.io/tesla-energy-meter/)
- [Run the browser connectivity test](https://brg2.github.io/tesla-energy-meter/connectivity.html)

## Install on iPhone

1. Open the app link in Safari while parked.
2. Tap **Share → Add to Home Screen**. Enable **Open as Web App** if Safari shows that switch, then tap **Add**.
3. Launch **Energy Meter** from the Home Screen. Choose **Try simulation** and then **Start demo trip** to see the meter. In **Settings**, enter your own electricity rate and other comparison values before driving with the live meter.

Safari can suspend the web app when it leaves the foreground or the phone locks. Keep it open to receive live updates. The service worker caches the app shell so it can reopen offline after its first successful load. Trips and settings are kept in the browser profile. iOS may treat Safari and the Home Screen installation as separate profiles, and browser storage can be cleared or evicted. Use **History → Export CSV** to keep a copy.

## Direct live setup and current availability

On December 4, 2026, Teslemetry returned HTTP 404 with no `Access-Control-Allow-Origin` header for a Fetch authorization preflight from `https://brg2.github.io`. The API accepted the same test from its own website origin. Chrome also blocked the direct fetch from a test GitHub Pages origin, including against the documented North American and European hosts. The browser sends the preflight before it sends the Bearer token. This needs a provider-side CORS change to allow the Pages origin and the authorization header for the read-only API routes below. The app ships the direct integration and simulation. Authenticated streaming against a real vehicle remains unverified.

Once the provider permits the origin:

1. In the [Teslemetry console](https://teslemetry.com/console), set up Fleet Telemetry on your vehicle. Teslemetry may require a streaming subscription, a virtual key or enabling third-party data streaming in the car.
2. In [Applications and API](https://teslemetry.com/console/api), create a token. Turn off **Full access**, select only **Vehicle data**, and untick **Vehicle location**. Leave all command, energy site and account permissions off. Teslemetry documents the metadata scope list as the Tesla account’s grants, so the app asks you to confirm the token restriction in Settings.
3. In the console’s vehicle **Telemetry Configuration**, enable the fields below at a cadence the console accepts. Confirm the configuration has synced. Prefer frequent, regular power samples where the vehicle and plan permit. A slow or threshold-suppressed power stream may yield partial coverage.
4. Enter the restricted token in the app. Use **Find vehicles** or enter the VIN directly. Save your electricity rate and select your vehicle. The app waits for telemetry as the vehicle comes online on its own.

On **Meter**, open **Connection details** to see whether the token is loaded, Teslemetry accepted the stream, and key trip fields arrived. The panel is available during setup and Simulation as well. The green **Receiving live vehicle data** status requires a recent, valid vehicle reading. A connected stream can still be waiting for the vehicle or for its configured fields. Use **Retry connection** for a failed connection or **Browser test** to check cross-origin access with a dummy token.

If the stream opens and the meter still waits for a reading, use **Connection details → Check vehicle setup** while parked. It reads the provider’s vehicle status, configured fields and latest cached meter timestamps. The cache is displayed in the diagnostic only. The check issues three read-only requests and does not wake the car or change streaming settings.

## Optional Mac Studio connection

The GitHub Pages app can connect through the ngrok agent on your Mac Studio while direct browser access is unavailable. The agent forwards the permitted requests to Teslemetry over verified HTTPS. Keep your Mac awake, online and running the agent during drives.

1. On the Mac Studio, install ngrok. Create `~/Library/Application Support/TeslaEnergyMeter/ngrok.yml` with the contents below. Insert an agent authtoken from your personal ngrok account and keep the file private. The launcher uses this file explicitly and clears inherited ngrok credential variables.
2. In the personal ngrok dashboard, find the development or reserved domain you want to assign to Energy Meter. From the repository directory on the Mac Studio, run `./scripts/run-ngrok.sh https://your-energy-meter-ngrok-domain`, substituting that exact origin. Leave the terminal running while you use the meter. Press Control-C to stop it. Separate authtokens on the same account can share the account’s default development domain.
3. In the PWA, select **Settings → Vehicle connection → Connection route → Mac Studio via ngrok**. Use the same restricted Teslemetry token and VIN, then save. Check **Connection details** on the Meter for stream and vehicle status.

```yaml
version: "3"
agent:
  authtoken: ""
  web_addr: 127.0.0.1:4041
```

The tracked [ngrok Traffic Policy](ngrok/traffic-policy.yml) handles the Pages preflight and forwards authenticated `GET` requests for vehicle discovery, the selected vehicle’s SSE endpoint, its Teslemetry streaming configuration and cache-only meter field lookups. The policy rejects other routes, methods, and token query parameters. The browser sends the restricted Teslemetry token only in the Authorization header. ngrok terminates the client HTTPS connection and passes the header through, so keep [Traffic Inspector full capture](https://ngrok.com/docs/obs/traffic-inspection/http-requests) disabled for this tunnel. The launcher also disables the agent’s local HTTP inspection.

The Pages build reads the **public tunnel origin** from the repository Actions variable `TESLA_METER_NGROK_URL`. If you change the domain, update that variable and rerun **Test and deploy Pages** on `main`. The build permits connections only to the exact configured ngrok origin and the direct Teslemetry API. For a local build, set `VITE_TESLA_METER_NGROK_URL` to the same origin. The tracked tunnel policy allows the production Pages origin.

## Telemetry and trip boundaries

| Field | Used for | Notes |
| --- | --- | --- |
| `Gear` | Display, demo trip boundaries | Display only for live driving. In Simulation mode, trips start at Drive/Reverse/Neutral and end at Park. |
| `Odometer` | Distance | Native miles. Mileage starts at the first in-trip sample. A monotonic odometer update within 30 seconds after an observed Park can complete the distance. |
| `VehicleSpeed` | Digital speed readout | Set a 1 second interval and minimum delta 0. Native mph converts to km/h in metric mode. The display clears after 5 seconds without a fresh sample. Cloud delivery can lag. |
| `PackCurrent`, `PackVoltage` | Instantaneous pack power and fallback for net energy | The meter uses −PackCurrent × PackVoltage ÷ 1,000 for discharge-positive kW, based on the direction observed on this Model Y. Negative meter power means energy returning to the battery. |
| `LifetimeEnergyUsed` | Cumulative battery discharge | kWh. The field catalog lists Model Y. This lifetime counter can increase while parked, so it is differenced only between in-session observations. |
| `LifetimeEnergyGainedRegen` | Cumulative energy from regenerative braking | kWh. Tesla documents it and the API lists the field, but the Teslemetry catalog lists no supported models for it. Availability on this Model Y remains unverified. |
| `BatteryLevel`, `EnergyRemaining` | Battery state of charge and energy remaining | The vehicle's reported percentage and nominal remaining kWh. Blank fields appear as a dash. |

`LifetimeEnergyUsedDrive` is documented for Tesla Semi and was excluded. `EnergyRemaining` describes a changing battery estimate and is used only for display. Charging energy counters measure a different quantity from driving energy. Gear was chosen over `DriveRail` to match Teslemetry’s [documented trip boundaries](https://api.teslemetry.com/llms/streaming.md).

The client uses three authenticated `GET` routes at `https://api.teslemetry.com`.

| Route | Purpose |
| --- | --- |
| `/api/metadata` | User-initiated vehicle discovery and scope check. |
| `/sse/{vin}?cache=true&topics=state%2Cdata` | Vehicle state and timestamped telemetry via fetch-based SSE. Cached measurements are excluded from trip accounting. |

The official [`@teslemetry/api` SDK](https://github.com/Teslemetry/typescript-teslemetry/tree/main/packages/api) exposes `vehicle.sse`, signal callbacks, topic selection, cache controls, cursor-based reconnect and exponential backoff using a generated Fetch client. This app uses a small Fetch SSE parser with the same documented wire protocol to keep the request surface read-only and manage storage and timestamps directly. Browser CORS rules apply to the SDK and to this implementation.

Fetch uses capped exponential backoff with jitter for retryable failures. The meter honors a readable `Retry-After` header and falls back to a 60-second minimum for HTTP 429. Authentication, authorization and unavailable-vehicle errors stop the connection until it is started again. The UI marks telemetry stale after 75 seconds without a fresh reading. Per-field timestamps deduplicate updates and late frames cannot move trip state backward. A decreasing cumulative value creates a new baseline and marks the trip partial.

## Calculations and coverage

- **Measured net battery energy** is the in-session increase in discharge kWh minus the in-session increase in regeneration kWh when both counters provide usable samples. The first reading of each counter is its baseline. The meter uses a production-based method selection on every sample: if a counter pair exists and both counters produce energy, and power integrates to more than 1.1× the counter total, power is preferred (wall-charge case where counters stay flat but power sees charging energy); otherwise if a counter pair exists and counters produce energy, counters are preferred (measured energy); otherwise power is used. The two energy methods are accumulated independently to avoid counting any energy twice.
- **Estimated net battery energy** integrates adjacent pack-power observations by the trapezoidal rule with actual sample times. It splits at zero to account for both discharge and regeneration in an interval. The samples must be at most 15 seconds apart, the voltage must be within 10 seconds of the current sample, and the app must have uninterrupted trip coverage. These bounds make slower power streams unsuitable for integration. A missing interval stays missing.
- **Estimated grid energy and cost** use net battery kWh divided by charging efficiency as a fraction, then multiply by the configured USD/kWh. The initial efficiency is an editable 90%. There is no default utility price for live driving. With time-of-use pricing, the trip uses its saved IANA time zone and the app weights each interval’s energy by the time spent in each tariff window. This estimates cost at driving-time prices, which can differ from what you paid when you charged.
- **Efficiency and comparison** use net battery Wh ÷ distance, estimated electricity cost ÷ distance, and distance in miles ÷ comparison US MPG × USD per US gallon. Savings are gasoline estimate minus electricity estimate. None of these values appears until its inputs are available.
- Existing live trips estimated from pack power are corrected once in IndexedDB, including their signed energy cost and any saved power baseline. A partial trip retains its original coverage.
- **Session boundaries** — A session starts on the first usable energy observation (pack power ≥ 0.1 kW in either direction, or a moving energy counter) or on a D/R/N sample. A live session ends only on manual reset, vehicle sleep/offline, or unrecoverable stream loss. Demo sessions end on Park.
- **Recovery** stores the active baselines, pricing and last accepted telemetry in IndexedDB. After an interruption, a session resumes on the first fresh sample that carries new fields — no gear match is required. A telemetry gap longer than 15 seconds is flagged. If continuity cannot be re-established (vehicle sleep, offline, or stale telemetry), the session ends at its last observed time. The power baseline is retained across an interruption: gaps ≤ 15 seconds integrate normally, while longer gaps are flagged as 'telemetry gap' and their interval is not counted. Counter deltas within 3 minutes still count, longer are flagged. Parking, sleep and manual reset prevent energy outside the observed interval from being assigned to that trip.
- **History** groups completed trips by trip end in the device’s calendar. Weeks start Monday. Totals add available estimates and show a count of partial or unpriced trips. Simulation data is accessible in its own history view. The CSV uses UTC timestamps, miles, kWh, USD, a VIN suffix, and the energy method and coverage notes.

## Privacy

No analytics, remote scripts, command calls, wake calls or browser location requests. The app uses a Bearer header for either direct Teslemetry access or the explicitly selected ngrok route. It suppresses redirects, cookies, referrers and browser caching on API calls. Production enforces a Content Security Policy that limits scripts and assets to this site and API connections to the approved endpoints. The service worker caches the same-origin application shell only.

The token stays in memory by default. **Remember token on this device** saves it unencrypted in IndexedDB, where code on this origin and someone with access to your browser profile can read it. **Remove credentials** disconnects and clears the token. **Erase local data** removes settings, credentials and trips from the current profile. Revoke tokens in Teslemetry to invalidate them at the provider.

## Development and deployment

Requirements are Node.js 24 or later and npm.

```sh
npm ci
npm run dev
npm test
npm run build
npx playwright install chromium
npm run test:e2e
npx playwright install webkit
PLAYWRIGHT_WEBKIT=1 npm run test:e2e
```

The browser suite runs against the production preview on port 4173. It covers simulation, regeneration, IndexedDB, CSV, offline app-shell recovery and the read-only live transport using a synthetic provider response. To manually test the packaged app, run `npm run preview`. The project uses relative asset and manifest URLs for the Pages repository path.

For a new repository, set **Settings → Pages → Build and deployment → Source → GitHub Actions**. The [Pages workflow](.github/workflows/pages.yml) installs from the lockfile, runs tests, builds the app, runs the Chromium browser tests and publishes `dist/` on `main`. It uses the GitHub Pages deployment action and GitHub’s short-lived deployment credentials. The workflow needs no Teslemetry secrets.

## Primary documentation

- [Teslemetry API guide](https://teslemetry.com/docs/getting-started/api/) and [Telemetry guide](https://teslemetry.com/docs/getting-started/telemetry/)
- [Teslemetry API reference](https://api.teslemetry.com/docs/), [OpenAPI specification](https://api.teslemetry.com/openapi.json) and [field catalog](https://api.teslemetry.com/fields.json)
- [Tesla developer portal](https://developer.tesla.com/) and [Tesla Fleet Telemetry signal definitions](https://developer.tesla.com/docs/fleet-api/fleet-telemetry/available-data)
