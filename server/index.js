'use strict'
const express = require('express')
const busboy = require('busboy')
const axios = require('axios')
const pg = require('pg')
const crypto = require('crypto')

const imageExtractor = require('./image-extractor.js')

const PORT = 8002
// Loopback only: nginx terminates TLS and proxies here. Binding all interfaces
// would serve the app over plain HTTP to anyone who can reach the port.
const HOST = '127.0.0.1'

const TWILIO_ACCOUNT_SID = 'AC826d0de709f5a8b8aabd6ecc1b7d1ec6'
const TWILIO_API_TOKEN =
	process.env['TWILIO_API_TOKEN'] ||
	(() => {
		throw new Error('Missing TWILIO_API_TOKEN')
	})()
const DB_PASSWORD =
	process.env['DB_PASSWORD'] ||
	(() => {
		throw new Error('Missing DB_PASSWORD')
	})()

const pool = new pg.Pool({
	host: 'localhost',
	database: 'mpg_calc',
	user: 'mpgcalc',
	password: DB_PASSWORD,
	max: 20,
	idleTimeoutMillis: 30000,
	connectionTimeoutMillis: 2000,
})

// Base URL Twilio was configured to POST to, e.g. 'https://api.textmpg.com'. Twilio
// signs the exact URL it requested, so behind a proxy req.protocol/req.get('host')
// can disagree with it and every signature fails. Set this in production.
const TWILIO_WEBHOOK_BASE_URL = process.env['TWILIO_WEBHOOK_BASE_URL'] || ''

// Twilio only ever hands us media on this host. Anything else is someone else's
// server, and we attach our account credentials to this request.
const TWILIO_MEDIA_HOST = 'api.twilio.com'

const app = express()

app.use(express.json())
app.use(express.urlencoded({ extended: false }))

// https://www.twilio.com/docs/usage/security#validating-requests
function twilioSignatureFor(authToken, url, params) {
	let data = url
	for (const key of Object.keys(params).sort()) {
		data += key + params[key]
	}
	return crypto
		.createHmac('sha1', authToken)
		.update(Buffer.from(data, 'utf-8'))
		.digest('base64')
}

function webhookUrlFor(req) {
	if (TWILIO_WEBHOOK_BASE_URL) {
		return TWILIO_WEBHOOK_BASE_URL.replace(/\/+$/, '') + req.originalUrl
	}
	return `${req.protocol}://${req.get('host')}${req.originalUrl}`
}

function isValidTwilioRequest(req) {
	const signature = req.get('X-Twilio-Signature')
	const url = webhookUrlFor(req)
	if (!signature) {
		console.error(
			`Webhook has no X-Twilio-Signature header. Would have validated against: ${url}`
		)
		return false
	}
	const expected = twilioSignatureFor(TWILIO_API_TOKEN, url, req.body || {})
	const a = Buffer.from(signature)
	const b = Buffer.from(expected)
	// timingSafeEqual throws on a length mismatch, so check that first
	const valid = a.length === b.length && crypto.timingSafeEqual(a, b)
	if (!valid) {
		// The URL below must match the webhook URL in the Twilio console byte
		// for byte. Token length catches whitespace/CRLF picked up when pasting
		// into EnvironmentFile; a real Twilio auth token is 32 hex chars.
		console.error(
			'Twilio signature mismatch.',
			`validated_url=${url}`,
			`params=${Object.keys(req.body || {})
				.sort()
				.join(',')}`,
			`auth_token_length=${TWILIO_API_TOKEN.length}`
		)
	}
	return valid
}

function isAllowedMediaUrl(url) {
	if (typeof url !== 'string' || url === '') {
		return false
	}
	try {
		const parsed = new URL(url)
		return (
			parsed.protocol === 'https:' &&
			parsed.hostname === TWILIO_MEDIA_HOST
		)
	} catch {
		return false
	}
}

// Twilio's Media resource redirects to a pre-signed CDN URL that needs no auth.
// axios would replay our credentials to whatever that redirect names, so follow
// it by hand and drop the auth on the way.
async function fetchMedia(url, auth, maxRedirects = 3) {
	let response = await axios.request({
		method: 'get',
		url: url,
		auth: auth,
		responseType: 'arraybuffer',
		maxRedirects: 0,
		validateStatus: (status) => status < 400,
	})
	for (let hop = 0; response.status >= 300 && hop < maxRedirects; hop++) {
		const location = response.headers['location']
		if (!location) {
			throw new Error(
				`Media redirect ${response.status} with no Location`
			)
		}
		response = await axios.request({
			method: 'get',
			url: new URL(location, url).toString(),
			responseType: 'arraybuffer',
			maxRedirects: 0,
			validateStatus: (status) => status < 400,
		})
	}
	if (response.status >= 300) {
		throw new Error('Too many media redirects')
	}
	return response
}

async function fetchMediaWithRetry(url, auth, maxRetries = 3) {
	if (!isAllowedMediaUrl(url)) {
		console.error(
			`Refusing to fetch media from disallowed URL: ${JSON.stringify(url)}`
		)
		return null
	}
	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		try {
			return await fetchMedia(url, auth)
		} catch (error) {
			console.error(
				`Attempt ${attempt}/${maxRetries} failed to fetch media from ${url}:`,
				error.message
			)
			if (attempt === maxRetries) {
				console.error(
					`Failed to fetch media after ${maxRetries} attempts, giving up`
				)
				return null
			}
			// Wait a bit before retrying (exponential backoff)
			await new Promise((resolve) =>
				setTimeout(resolve, Math.pow(2, attempt) * 100)
			)
		}
	}
}

// Pairing writes two rows that must land together: a new image carrying the
// fueling_id, and the existing opposite-class image updated to match. If only
// one lands, that fueling_id is orphaned and the report page can never render
// it. pool.query() takes an arbitrary connection each call, so the pair needs
// an explicit transaction on one client.
async function withTransaction(fn) {
	const client = await pool.connect()
	try {
		await client.query('BEGIN')
		const result = await fn(client)
		await client.query('COMMIT')
		return result
	} catch (error) {
		try {
			await client.query('ROLLBACK')
		} catch (rollbackError) {
			console.error('Rollback failed:', rollbackError.message)
		}
		throw error
	} finally {
		client.release()
	}
}

function escapeXml(text) {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
}

function sendTwiml(res, message) {
	res.status(200)
	// TwiML is XML, not HTML, and the declaration must be the very first byte
	res.setHeader('Content-Type', 'text/xml')
	res.end(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n    <Message>${escapeXml(message)}</Message>\n</Response>`
	)
}

app.get('/foo', (req, res) => {
	res.write('Hiiiii')
	res.end()
})

app.post('/webhooks/twilio', async (req, res) => {
	// Do this before anything else: an unsigned request is not from Twilio, and
	// everything below it either forwards the body, logs it, or spends money.
	if (!isValidTwilioRequest(req)) {
		console.error(
			'Rejected webhook with missing or invalid Twilio signature'
		)
		res.status(403)
		res.setHeader('Content-Type', 'text/plain')
		res.write('Invalid Twilio signature')
		res.end()
		return
	}
	try {
		await handleTwilioWebhook(req, res)
	} catch (error) {
		console.error('Error handling Twilio webhook:', error)
		if (!res.headersSent) {
			sendTwiml(
				res,
				'Sorry, something went wrong on our end. Please try again in a few minutes.'
			)
		}
	}
})

// --- Texted corrections -----------------------------------------------------
// A message with no image is treated as a correction to the most recent
// reading, e.g. "12.5", "gallons 12.5", "mileage 50,321".

// Generous upper bounds -- these exist to reject an OCR-scale typo or a
// mistyped digit, not to police unusual vehicles.
const MAX_MILEAGE = 2000000
const MAX_GALLONS = 200

const MILEAGE_WORDS = /\b(mileage|miles|mi|odometer|odo)\b/i
const GALLONS_WORDS = /\b(gallons|gallon|gals|gal|gas|fuel)\b/i

// Returns { field, value } where field is 'mileage', 'gallons', or null when
// the text named neither and the value has to speak for itself. null overall
// = not a correction at all.
function parseCorrection(body) {
	if (typeof body !== 'string') {
		return null
	}
	const text = body.trim()
	if (text === '') {
		return null
	}
	// Strip thousands separators so "50,321" reads as one number
	const match = text.replace(/(\d),(\d)/g, '$1$2').match(/-?\d+(?:\.\d+)?/)
	if (!match) {
		return null
	}
	const value = Number(match[0])
	if (!Number.isFinite(value)) {
		return null
	}
	let field = null
	if (MILEAGE_WORDS.test(text)) {
		field = 'mileage'
	} else if (GALLONS_WORDS.test(text)) {
		field = 'gallons'
	}
	return { field: field, value: value }
}

// Corrections target the most recent image of whichever class owns the field,
// so "gallons 12.5" finds the last pump even if the odometer arrived after it.
// Works out whether a bare number means gallons or mileage.
//
// Above a tank's capacity it can only be an odometer, and that needs no
// lookup. Below it the number is genuinely ambiguous -- 150 could be a tank on
// a big truck or the odometer of a car barely off the lot -- so fall back to
// the user's own history. An odometer only ever climbs, which makes a previous
// reading a hard floor for what can count as mileage.
//
// Read two and anchor on the second: corrections target the most recent
// odometer, so that reading is precisely the one under suspicion. With only
// one on file there is no trusted anchor, and a small number is far more
// likely to be gallons than a first fill-up at single-digit mileage.
async function inferField(phoneNumber, value) {
	if (value > MAX_GALLONS) {
		return 'mileage'
	}
	const rows = await pool.query(
		'SELECT mileage FROM images WHERE phone_number = $1 AND class = $2 AND mileage IS NOT NULL ORDER BY inserted_at DESC LIMIT 2',
		[phoneNumber, 'odometer']
	)
	if (rows.rows.length < 2) {
		return 'gallons'
	}
	const previousReading = rows.rows[1].mileage
	return value >= previousReading ? 'mileage' : 'gallons'
}

async function applyCorrection(phoneNumber, correction) {
	const field =
		correction.field || (await inferField(phoneNumber, correction.value))

	if (field === 'mileage') {
		const value = Math.floor(correction.value)
		if (!(value >= 0 && value <= MAX_MILEAGE)) {
			return { status: 'out-of-range', field: field }
		}
		return updateReading(phoneNumber, 'odometer', field, value)
	}

	const value = Math.round(correction.value * 1000) / 1000
	if (!(value > 0 && value <= MAX_GALLONS)) {
		return { status: 'out-of-range', field: field }
	}
	return updateReading(phoneNumber, 'pump', field, value)
}

async function updateReading(phoneNumber, imageClass, field, value) {
	const rows = await pool.query(
		'SELECT id, mileage, gallons FROM images WHERE phone_number = $1 AND class = $2 ORDER BY inserted_at DESC LIMIT 1',
		[phoneNumber, imageClass]
	)
	if (rows.rows.length === 0) {
		return { status: 'no-target', field: field }
	}
	const image = rows.rows[0]
	// Two literal statements rather than an interpolated column name: `field`
	// is internal, but keeping SQL free of string building keeps it that way.
	// updated_at is set by hand because migration 1 attached its trigger to a
	// table that does not exist, so images never gets one.
	if (field === 'mileage') {
		await pool.query(
			'UPDATE images SET mileage = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
			[value, image.id]
		)
	} else {
		await pool.query(
			'UPDATE images SET gallons = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
			[value, image.id]
		)
	}
	return {
		status: 'ok',
		field: field,
		value: value,
		previous: image[field],
		id: image.id,
	}
}

const HELP_TEXT =
	'Send a photo of your gas pump and your odometer to log a fill-up. ' +
	"To fix a reading, just text the number \u2014 e.g. '12.5' for gallons or " +
	"'50321' for mileage."

async function handleTextMessage(phoneNumber, body) {
	const correction = parseCorrection(body)
	if (!correction) {
		return HELP_TEXT
	}
	const result = await applyCorrection(phoneNumber, correction)
	switch (result.status) {
		case 'ok': {
			const previous =
				result.previous === null || result.previous === undefined
					? 'blank'
					: result.previous
			return `Updated ${result.field} to ${result.value} (was ${previous}).`
		}
		case 'no-target':
			return result.field === 'gallons'
				? "You haven't sent a pump photo yet, so there are no gallons to correct."
				: "You haven't sent an odometer photo yet, so there is no mileage to correct."
		case 'out-of-range':
			return `That doesn't look like a valid ${result.field} reading.`
		default:
			return HELP_TEXT
	}
}

// Twilio numbers attachments MediaUrl0..MediaUrlN and reports the count in
// NumMedia. Only MediaUrl0 was ever read, so a message carrying both the pump
// and the odometer silently dropped one of them.
const MAX_MEDIA = 10

function collectMediaUrls(body) {
	const declared = Number(body.NumMedia)
	const count =
		Number.isFinite(declared) && declared > 0
			? Math.min(declared, MAX_MEDIA)
			: MAX_MEDIA
	const urls = []
	for (let i = 0; i < count; i++) {
		const url = body[`MediaUrl${i}`]
		// NumMedia is absent from hand-built payloads, so stop at the first gap
		if (!url) {
			break
		}
		urls.push(url)
	}
	return urls
}

async function handleTwilioWebhook(req, res) {
	if (!process.env.SUPPRESS_WEBHOOK_FORWARDING) {
		axios
			.request({
				method: 'post',
				url: 'https://mpg-calc.ngrok.io/webhooks/twilio',
				headers: {
					'Content-Type': 'application/json',
				},
				data: req.body,
			})
			.catch((e) => console.log('webhook forwarding error'))
	}
	// XXX filter by mime type here for "security"
	console.log(req.body)

	// No image means this is a texted correction, not a fill-up photo. Handle
	// it before the media fetch, which would otherwise burn three retries on
	// an undefined URL and reply "couldn't retrieve your image".
	const mediaUrls = collectMediaUrls(req.body)
	if (mediaUrls.length === 0) {
		sendTwiml(res, await handleTextMessage(req.body.From, req.body.Body))
		return
	}

	const images = []
	for (const mediaUrl of mediaUrls) {
		const response = await fetchMediaWithRetry(mediaUrl, {
			username: TWILIO_ACCOUNT_SID,
			password: TWILIO_API_TOKEN,
		})
		if (!response) {
			// One unreadable attachment shouldn't discard the others
			continue
		}
		const base64Image = response.data.toString('base64')
		const image_url = `data:image/jpeg;base64,${base64Image}`
		images.push({
			image_url: image_url,
			type: await imageExtractor.classify(image_url),
		})
	}

	if (images.length === 0) {
		console.error('Failed to fetch media, sending error response to user')
		sendTwiml(
			res,
			"Sorry, we couldn't retrieve your image. Please try again."
		)
		return
	}

	// Both halves of a fill-up in one message. Pair these two with each other
	// rather than letting each search the history for a partner, which could
	// match a stale unpaired row left over from a previous fill-up.
	const pump = images.find((image) => image.type == imageExtractor.PUMP)
	const odometer = images.find(
		(image) => image.type == imageExtractor.ODOMETER
	)
	if (pump && odometer) {
		sendTwiml(
			res,
			await processBothImages(
				req.body.From,
				pump.image_url,
				odometer.image_url
			)
		)
		return
	}

	// Otherwise handle each attachment on its own; the last reply wins.
	let smsResponseMessageText = ''
	for (const image of images) {
		smsResponseMessageText = await processSingleImage(
			req.body.From,
			image.type,
			image.image_url
		)
	}
	sendTwiml(res, smsResponseMessageText)
}

// A pump and an odometer in the same message are known to belong together, so
// both rows are written up front with a shared fueling_id -- no history search,
// and no window where one exists without the other.
async function processBothImages(phoneNumber, pumpImageUrl, odometerImageUrl) {
	console.log('classified as a pump and odometer pair')
	const gallons = await imageExtractor.extractGallons(pumpImageUrl)
	let mileage = await imageExtractor.extractMileage(odometerImageUrl)
	mileage = Math.floor(mileage)
	console.log('gallons', gallons, 'mileage', mileage)

	const carId = await findBestMatchingCar(phoneNumber, mileage)
	const fueling_id = crypto.randomUUID()
	await withTransaction(async (client) => {
		await client.query(
			'INSERT INTO images (class, mileage, fueling_id, phone_number, car_id) VALUES ($1, $2, $3, $4, $5)',
			['odometer', mileage, fueling_id, phoneNumber, carId]
		)
		await client.query(
			'INSERT INTO images (class, gallons, fueling_id, phone_number, car_id) VALUES ($1, $2, $3, $4, $5)',
			['pump', gallons, fueling_id, phoneNumber, carId]
		)
	})
	return `Received two images at once :/. View results at https://textmpg.com/${phoneNumber}`
}

async function processSingleImage(phoneNumber, type, image_url) {
	if (type == imageExtractor.ODOMETER) {
		console.log('classified as odometer')
		let mileage = await imageExtractor.extractMileage(image_url)
		mileage = Math.floor(mileage)
		console.log('mileage', mileage)

		// Find the best matching car for this odometer reading
		const carId = await findBestMatchingCar(phoneNumber, mileage)

		// Check to see if there are any unbound pumps
		const rows = await pool.query(
			"SELECT id, car_id FROM images WHERE class = 'pump' AND fueling_id IS NULL AND phone_number = $1 ORDER BY inserted_at desc LIMIT 1",
			[phoneNumber]
		)
		if (rows.rows.length == 0) {
			await pool.query(
				'INSERT INTO images (class, mileage, phone_number, car_id) VALUES ($1, $2, $3, $4)',
				['odometer', mileage, phoneNumber, carId]
			)
			return 'Thanks for the odometer pic, send the pump!'
		}
		const [{ id: pump_image_id }] = rows.rows
		const fueling_id = crypto.randomUUID()
		await withTransaction(async (client) => {
			await client.query(
				'INSERT INTO images (class, mileage, fueling_id, phone_number, car_id) VALUES ($1, $2, $3, $4, $5)',
				['odometer', mileage, fueling_id, phoneNumber, carId]
			)
			await client.query(
				'UPDATE images SET fueling_id = $1, car_id = $2 WHERE id = $3',
				[fueling_id, carId, pump_image_id]
			)
		})
		return `Matched odometer with the pump, view results at https://textmpg.com/${phoneNumber}`
	}

	if (type == imageExtractor.PUMP) {
		console.log('classified as pump')
		const gallons = await imageExtractor.extractGallons(image_url)
		console.log('gallons', gallons)
		// Check to see if there are any unbound odometers
		const rows = await pool.query(
			"SELECT id, car_id FROM images WHERE class = 'odometer' AND fueling_id IS NULL AND phone_number = $1 ORDER BY inserted_at desc LIMIT 1",
			[phoneNumber]
		)
		if (rows.rows.length == 0) {
			await pool.query(
				'INSERT INTO images (class, gallons, phone_number) VALUES ($1, $2, $3)',
				['pump', gallons, phoneNumber]
			)
			return 'Thanks for the pump pic \u{1F609} send the odometer!'
		}
		const [{ id: odometer_image_id, car_id: car_id }] = rows.rows
		const fueling_id = crypto.randomUUID()
		await withTransaction(async (client) => {
			await client.query(
				'INSERT INTO images (class, gallons, fueling_id, car_id, phone_number) VALUES ($1, $2, $3, $4, $5)',
				['pump', gallons, fueling_id, car_id, phoneNumber]
			)
			await client.query(
				'UPDATE images SET fueling_id = $1, car_id = $2 WHERE id = $3',
				[fueling_id, car_id, odometer_image_id]
			)
		})
		return `Matched pump with the odometer, view results at https://textmpg.com/${phoneNumber}`
	}

	return "Sorry, that didn't look like a gas pump or an odometer. Please try another photo."
}

app.get('/', async (req, res) => {
	// Sorry
	res.header('Content-Type', 'text/html')

	res.write(`
		<!DOCTYPE html>
		<html>
		<head>
		<title> Track your gas mileage easily</title>
		<script src="https://kit.fontawesome.com/8307bbcf03.js" crossorigin="anonymous"></script>
		<script src="https://cdn.tailwindcss.com"></script>
		<script defer src="https://unpkg.com/alpinejs@3.x.x/dist/cdn.min.js"></script>
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		</head>
		<body>
		<div class="m-4">
			<p>
				Track you gas mileage by texting pictures of your odometer and gas pump after you fill up!
			</p>
			<p>
				Text START to (906) 256-6929 to begin.
			</p>
			<p>
				© 2025 textMPG
			</p>
		</div>
		</body>
		</html>`)
	res.end()
})

// NOTE: these report pages are intentionally public -- anyone who knows a
// number can view its fuel history. That is a deliberate product decision
// (the SMS reply hands the recipient a plain link, with no account or login
// to get in the way), not an oversight. Revisit only if the data model grows
// to hold something more sensitive than mileage and gallons.
app.get('/:phoneNumber', async (req, res) => {
	try {
		await renderMileageReport(req, res)
	} catch (error) {
		console.error('Error rendering mileage report:', error)
		if (!res.headersSent) {
			res.status(500)
			res.setHeader('Content-Type', 'text/plain')
			res.end('Sorry, something went wrong loading this report.')
		} else {
			// Body already streaming; all we can do is stop cleanly rather
			// than leave the connection hanging.
			res.end()
		}
	}
})

async function renderMileageReport(req, res) {
	let phoneNumber = req.params.phoneNumber || ''
	phoneNumber = phoneNumber.replace(/\D/g, '')
	if (phoneNumber == '') {
		res.status(404)
		res.write('Unable to find mileage, no phone number given')
		res.end()
		return
	}
	// TODO: Pagination
	const rows = await getImagesForPhone(phoneNumber)
	if (rows.length == 0) {
		res.status(404)
		res.write('Unable to find mileage for ' + req.params.phoneNumber)
		res.end()
		return
	}
	// Step 1: Group by car first
	const carGroups = {}
	for (const image of rows) {
		if (!carGroups[image.car_id]) {
			carGroups[image.car_id] = {
				carInfo: {
					id: image.car_id,
					make: image.make,
					model: image.model,
					year: image.year,
				},
				images: [],
			}
		}
		carGroups[image.car_id].images.push(image)
	}

	// Step 2: Process each car's timeline
	const cars = []
	for (const carGroup of Object.values(carGroups)) {
		// Group into fuelings for this car
		const fuelingObj = {}
		for (const image of carGroup.images) {
			if (!fuelingObj[image.fueling_id]) {
				fuelingObj[image.fueling_id] = []
			}
			fuelingObj[image.fueling_id].push(image)
		}
		// A fueling is normally two rows (pump + odometer), but a write that
		// failed before transactions were introduced can leave a single
		// orphaned row. Destructuring a pair here used to throw and take the
		// whole process down, so read the group defensively and skip any
		// fueling that can't produce an MPG figure.
		const fuelings = []
		for (const [fuelingId, images] of Object.entries(fuelingObj)) {
			const firstNonNull = (field) => {
				const match = images.find(
					(image) =>
						image[field] !== null && image[field] !== undefined
				)
				return match ? match[field] : null
			}
			const mileage = firstNonNull('mileage')
			const gallons = firstNonNull('gallons')
			if (mileage === null || gallons === null) {
				console.warn(
					`Skipping incomplete fueling ${fuelingId}: mileage=${mileage} gallons=${gallons}`
				)
				continue
			}
			fuelings.push({
				mileage: mileage,
				gallons: gallons,
				inserted_at: firstNonNull('inserted_at'),
				type: 'fueling',
			})
		}
		fuelings.sort((f1, f2) => f1.mileage - f2.mileage)

		// Calculate segments + mpg per segment for this car
		const timeline = []
		for (let i = 0; i < fuelings.length; i++) {
			if (i == 0) {
				timeline.push(fuelings[i])
				continue
			}
			const distance = fuelings[i].mileage - fuelings[i - 1].mileage
			const gallons = fuelings[i].gallons
			const mpg = distance / gallons
			timeline.push({
				type: 'segment',
				mpg: mpg,
				distance: distance,
			})
			timeline.push(fuelings[i])
		}
		timeline.reverse()

		cars.push({
			...carGroup.carInfo,
			timeline: timeline,
		})
	}

	let phoneNumberFormatted = rows[0].phone_number.substring(2)
	phoneNumberFormatted = formatPhoneNumber(phoneNumberFormatted)
	// Sorry
	res.header('Content-Type', 'text/html')

	res.write(`
		<!DOCTYPE html>
		<html>
		<head>
		<title> Mileage for ${phoneNumberFormatted}</title>
		<script src="https://kit.fontawesome.com/8307bbcf03.js" crossorigin="anonymous"></script>
		<script src="https://cdn.tailwindcss.com"></script>
		<script defer src="https://unpkg.com/alpinejs@3.x.x/dist/cdn.min.js"></script>
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<script>
			function formatTimestamp(timestamp) {
				if (!timestamp) return '';
				const date = new Date(timestamp);
				return date.toLocaleDateString('en-US', {
					year: 'numeric',
					month: 'short',
					day: 'numeric',
					hour: 'numeric',
					minute: '2-digit',
					hour12: true,
				});
			}

			// Format all timestamps after DOM loads
			document.addEventListener('DOMContentLoaded', function() {
				document.querySelectorAll('[data-timestamp]').forEach(function(el) {
					el.textContent = formatTimestamp(el.getAttribute('data-timestamp'));
				});
			});
		</script>
		</head>
		<body>
		<div class="m-4">
			<h1 class="text-xl"> <span class="text-slate-900"> Mileage Report</span></h1>
			<i class="fa-solid fa-phone mr-1 text-slate-500"></i> ${phoneNumberFormatted}
		</div>`)

	for (let carIndex = 0; carIndex < cars.length; carIndex++) {
		const car = cars[carIndex]
		const carName = [car.year, car.make, car.model]
			.filter(Boolean)
			.join(' ')

		res.write(`
		<div x-data="{ open: false }" class="m-4 border border-slate-200 rounded-lg">
			<div class="bg-slate-50 p-4 cursor-pointer" @click="open = !open">
				<div class="flex items-center justify-between">
					<h2 class="text-lg font-medium">
						<i class="fa-solid fa-car mr-2 text-slate-600"></i>
						${carName || `Car ${car.id}`}
					</h2>
					<i class="fa-solid fa-chevron-down transform transition-transform" :class="{ 'rotate-180': open }"></i>
				</div>
			</div>
			<div x-show="open" x-transition class="p-4">
				<div class="flex flex-col" id="timeline-${car.id}">`)

		for (let i = 0; i < car.timeline.length; i++) {
			const event = car.timeline[i]
			if (i != 0) {
				res.write(
					`<div class="bg-slate-200 w-1 h-12 ml-1 ${i % 2 ? 'rounded-t' : 'rounded-b'}"></div>`
				)
			}
			res.write(`<div class="flex">`)
			if (event.type == 'segment') {
				res.write(`
				<div class="bg-slate-200 w-1 h-12 ml-1"></div>
				`)
			}

			res.write(`
				<div class="pr-2 flex items-center">`)

			if (event.type == 'fueling') {
				res.write(
					`<i class="fa-solid fa-gas-pump block text-slate-500"></i>`
				)
			} else if (event.type == 'segment') {
				res.write(
					`<i class="fa-solid fa-car pl-2 block text-slate-500"></i>`
				)
			}

			res.write(`
				</div><div>${capitalize(event.type)}<br/>`)
			if (event.type == 'fueling') {
				res.write(
					`<span class="text-slate-500">Gallons: ${event.gallons} &bull; Odo: ${numberWithCommas(event.mileage)}</span><br/><span class="text-slate-400 text-sm" data-timestamp="${event.inserted_at}"></span>`
				)
			} else if (event.type == 'segment') {
				res.write(
					`<span class="text-slate-500">MPG: ${Math.round(event.mpg * 10) / 10} &bull; Distance: ${event.distance} mi</span>`
				)
			}
			res.write(`</div>
				</div>`)
		}

		res.write(`
				</div>
			</div>
		</div>`)
	}

	res.write('</body></html>')
	res.end()
}

// Only start server if this file is run directly (not imported for testing)
if (require.main === module) {
	app.listen(PORT, HOST, (err) => {
		if (err) {
			throw err
		}
		console.log(`listening on ${HOST}:${PORT}`)
	})
}

function capitalize(string) {
	return string.charAt(0).toUpperCase() + string.slice(1)
}

function numberWithCommas(x) {
	return x.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

const getImagesForPhone = async (phoneNumber) => {
	phoneNumber = phoneNumber.replace(/\D/g, '')
	let rows = await pool.query(
		`SELECT i.id, i.class, i.mileage, i.gallons, i.inserted_at, i.updated_at, i.fueling_id, i.phone_number, i.car_id,
		        c.make, c.model, c.year
		 FROM images i
		 INNER JOIN cars c ON i.car_id = c.id
		 WHERE i.phone_number = $1 AND i.fueling_id IS NOT NULL`,
		['+' + phoneNumber]
	)
	if (rows.rows.length > 0) {
		return rows.rows
	}
	rows = await pool.query(
		`SELECT i.id, i.class, i.mileage, i.gallons, i.inserted_at, i.updated_at, i.fueling_id, i.phone_number, i.car_id,
		        c.make, c.model, c.year
		 FROM images i
		 INNER JOIN cars c ON i.car_id = c.id
		 WHERE i.phone_number = $1 AND i.fueling_id IS NOT NULL`,
		['+1' + phoneNumber]
	)
	if (rows.rows.length > 0) {
		return rows.rows
	}
	return []
}

function formatPhoneNumber(phoneNumberString) {
	var cleaned = ('' + phoneNumberString).replace(/\D/g, '')
	var match = cleaned.match(/^(\d{3})(\d{3})(\d{4})$/)
	if (match) {
		return '(' + match[1] + ') ' + match[2] + '-' + match[3]
	}
	return null
}

async function findBestMatchingCar(phoneNumber, newMileage) {
	// Get all cars for this phone number
	const carsResult = await pool.query(
		'SELECT id FROM cars WHERE phone_number = $1',
		[phoneNumber]
	)

	if (carsResult.rows.length === 0) {
		throw new Error('No cars found for this phone number')
	}

	if (carsResult.rows.length === 1) {
		return carsResult.rows[0].id
	}

	// Get the most recent odometer reading for each car
	const carDistances = []
	for (const car of carsResult.rows) {
		const lastOdometerResult = await pool.query(
			'SELECT mileage FROM images WHERE phone_number = $1 AND car_id = $2 AND class = $3 ORDER BY inserted_at DESC LIMIT 1',
			[phoneNumber, car.id, 'odometer']
		)

		if (lastOdometerResult.rows.length > 0) {
			const lastMileage = lastOdometerResult.rows[0].mileage
			const distance = Math.abs(newMileage - lastMileage)
			carDistances.push({ carId: car.id, distance, lastMileage })
		}
	}

	if (carDistances.length === 0) {
		// No previous odometer readings, use first car
		return carsResult.rows[0].id
	}

	// Find the car with the smallest distance
	carDistances.sort((a, b) => a.distance - b.distance)
	const closestCar = carDistances[0]

	// Error if the closest car is more than 1000 miles away
	if (closestCar.distance > 1000) {
		throw new Error(
			`New odometer reading ${newMileage} is ${closestCar.distance} miles away from closest car's last reading of ${closestCar.lastMileage}. Maximum allowed distance is 1000 miles.`
		)
	}

	return closestCar.carId
}

module.exports = {
	app,
	findBestMatchingCar,
	parseCorrection,
	inferField,
	capitalize,
	numberWithCommas,
	formatPhoneNumber,
}
