- Am I near a gas station
- Am I stopped for long enough to gas up -- send notification
- Accept photos of 7 seg displays
- log raw data for analysis

- Idea: SMS/MMS version

A/ Set up backend
<!-- 	- Create user for database
	- Deploy node app
	- Express server that accepts file uploads
	- poke file into GCS
	- Send file to chat GPT
		- Figure out if its gas pump or odometer
		- Read number
	- Store reading in database
	- Database table
		- user_id, -->
	- come up with schema
	- set up twillio
	- write data to db
	- query api?
B/ Send photo to backend
C/ Query backend for mpg data and display in table





# Data model

T Images
- type: unknown, pump, odometer
- mileage
- gallons
- timestamps
- fueling id


Segments


json out:

[
	{start, end, length, gallons, mpg}
]


on image:
process to know type and number
assign fueling:
 - Date range query for last hour
 - if opposite type Image exists, assign both same fueling id


#
ngrok http --region=us --hostname=mpg-calc.ngrok.io 8002

<!--
app.post('/upload', (req, res) => {
	const bb = busboy({ headers: req.headers })
	bb.on('file', (name, file, info) => {
		const { filename, encoding, mimeType } = info
		let fileBuffer = null
		console.log(
			`File [${name}]: filename: %j, encoding: %j, mimeType: %j`,
			filename,
			encoding,
			mimeType
		)
		file.on('data', (data) => {
			if (!fileBuffer) {
				fileBuffer = data
				return
			}
			fileBuffer = Buffer.concat([fileBuffer, data])
		}).on('close', () => {
			const base64Image = fileBuffer.toString('base64')
			// lol
		})
	})
	bb.on('field', (name, val, info) => {
		console.log(`Field [${name}]: value: %j`, val)
	})
	bb.on('close', () => {
		console.log('Done parsing form!')
		res.writeHead(303, { Connection: 'close', Location: '/' })
		res.end()
	})
	req.pipe(bb)
}) -->



fuk deploy this guy 😇

# Design decisions

## Report pages are public by design

`GET /:phoneNumber` needs no auth: anyone who knows a phone number can view
that number's fuel history. This is intentional, not an oversight. The whole
product is "text a photo, get a link back" -- putting an account or a login in
front of that link would break the core flow, and the data is mileage and
gallons, nothing sensitive.

Security reviews will flag this every time. It's a deliberate trade-off; the
point at which to revisit it is if the data model grows to hold something
worth protecting, or if number enumeration starts being abused.

# Deploy steps

Config and secrets are NOT set by hand any more -- they live in the systemd
unit (`server/deploy/mpg-calc.service`) and `/etc/mpg-calc/secrets.env`.

## One-time host setup

Do this once before the first deploy, or the deploy will fail on chown.

```bash
# service account, no login shell, no home
sudo useradd --system --no-create-home --shell /usr/sbin/nologin mpgcalc

# node, relocated out of /root so the service user can execute it.
# nvm keeps node under /root/.nvm, which is mode 700 -- unreadable by mpgcalc.
# Versioned directory plus a symlink, so later upgrades are one repoint.
ls /root/.nvm/versions/node/                       # pick the version in use
sudo cp -a /root/.nvm/versions/node/vXX.Y.Z /opt/node-vXX.Y.Z
sudo chown -R root:root /opt/node-vXX.Y.Z
sudo ln -s /opt/node-vXX.Y.Z /opt/node
/opt/node/bin/node --version                       # sanity check

# secrets file, root-owned; systemd reads it before dropping privileges
sudo mkdir -p /etc/mpg-calc
sudo cp server/deploy/mpg-calc.env.example /etc/mpg-calc/secrets.env
sudo chown root:root /etc/mpg-calc/secrets.env
sudo chmod 600 /etc/mpg-calc/secrets.env
sudo $EDITOR /etc/mpg-calc/secrets.env   # fill in the three values

# the unit itself
sudo cp server/deploy/mpg-calc.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mpg-calc.service
```

nvm stays installed for interactive root use; the service no longer depends on
it. When you upgrade node, copy the new build to `/opt/node` and restart --
`ExecStart=` is version-agnostic so the unit needs no edit.

## Every deploy

```bash
./server/scripts/deploy
```

That tars the tree (node_modules included), scps it up, unpacks to
`/opt/mpg-calc/server`, chowns it to `mpgcalc`, and restarts the service.

Migrations are still manual -- run them before restarting if the deploy
includes a new one.

## Changing config

Edit `server/deploy/mpg-calc.service`, then on the droplet:

```bash
sudo cp server/deploy/mpg-calc.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart mpg-calc.service
```

`TWILIO_WEBHOOK_BASE_URL` must exactly match the URL configured in the Twilio
console. Twilio signs the URL it requested; if this disagrees, every inbound
webhook is rejected with a 403.

## Upgrading Node

Node 20 reached end of life on 2026-04-30. It receives no further security
patches, including for the runtime's own TLS and HTTP stacks, so this is worth
doing ahead of the remaining npm advisories.

Which version:

| Version | Status   | End of life |
| ------- | -------- | ----------- |
| 20      | **EOL**  | 2026-04-30  |
| 22 LTS  | maintained | 2027-04-30 |
| 24 LTS  | maintained | 2028-04-30 |

Go to 24 unless there's a reason not to -- 22 is only about eight months from
its own EOL, which buys another round of this same work next spring. Nothing in
the app uses native addons (pg, axios, express and busboy are all pure JS), so
there is no rebuild step either way.

### 1. Verify locally before touching the droplet

The deploy ships `node_modules` from your laptop, so the local major version
should match what prod runs. Test on the target first:

```bash
nvm install 24 && nvm use 24
cd server && rm -rf node_modules && npm install && npm test
```

All tests must pass before continuing.

### 2. Make /opt/node a symlink (existing droplet only)

The current `/opt/node` is a real directory, which makes swapping versions a
non-atomic move. Convert it once so upgrades and rollbacks become a single
symlink repoint. (A host built from "One-time host setup" above is already
laid out this way -- skip to step 3.)

```bash
mv /opt/node /opt/node-v20
ln -s /opt/node-v20 /opt/node
/opt/node/bin/node --version    # unchanged, still v20.x
```

The unit needs no edit -- `ExecStart=/opt/node/bin/node` resolves the symlink
at exec time, which is why it was written version-agnostic.

### 3. Install the new build

```bash
NODE_VERSION=v24.9.0        # check https://nodejs.org/en/download for current
cd /tmp
curl -fsSLO https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz

# Verify the download before unpacking it as root
curl -fsSL https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt \
  | grep "node-$NODE_VERSION-linux-x64.tar.xz" | sha256sum -c -

tar -xJf node-$NODE_VERSION-linux-x64.tar.xz -C /opt
mv /opt/node-$NODE_VERSION-linux-x64 /opt/node-$NODE_VERSION
/opt/node-$NODE_VERSION/bin/node --version   # confirm before switching
```

The old version stays on disk untouched, so nothing is committed yet.

### 4. Switch and restart

```bash
ln -sfn /opt/node-$NODE_VERSION /opt/node
systemctl restart mpg-calc.service
systemctl --no-pager status mpg-calc.service
/opt/node/bin/node --version
```

Then confirm it actually serves traffic -- text a pump photo and watch
`./server/scripts/tail-prod` for `classified as pump`. A clean start is not
proof; the process can boot and still fail on first request.

### Rollback

Symlink back and restart. No reinstall, no download:

```bash
ln -sfn /opt/node-v20 /opt/node
systemctl restart mpg-calc.service
```

Keep the previous version directory until the new one has handled real traffic
for a few days, then `rm -rf /opt/node-v20`.

## Logs

```bash
./server/scripts/tail-prod
```

# Dumb database stuff
```sql
su - postgres
psql

CREATE DATABASE mpg_calc;

CREATE USER mpgcalc WITH PASSWORD 'asdfasdf';
-- might need to reconnect to the new db and then run this:
GRANT ALL ON SCHEMA public TO mpgcalc;

-- -- might need this:
-- GRANT USAGE ON SCHEMA public TO mpgcalc;
-- GRANT CREATE ON SCHEMA public TO mpgcalc;
-- -- if you need to read/write existing tables:
-- GRANT SELECT, INSERT, UPDATE, DELETE
--   ON ALL TABLES IN SCHEMA public
--   TO mpgcalc;
-- -- to cover tables created in the future:
-- ALTER DEFAULT PRIVILEGES IN SCHEMA public
--   GRANT SELECT, INSERT, UPDATE, DELETE
--   ON TABLES TO mpgcalc;
```
