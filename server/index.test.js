'use strict'

process.env.TWILIO_API_TOKEN = 'test-token'
process.env.DB_PASSWORD = 'test-password'
process.env.OPENAI_API_KEY = 'test-key'
process.env.SUPPRESS_WEBHOOK_FORWARDING = 'true'
// Pin the URL Twilio signs so tests don't have to know supertest's ephemeral port
process.env.TWILIO_WEBHOOK_BASE_URL = 'https://test.example.com'

const request = require('supertest')
const express = require('express')
const crypto = require('crypto')

jest.mock('axios')
jest.mock('pg')
jest.mock('./image-extractor')

const axios = require('axios')
const pg = require('pg')
const imageExtractor = require('./image-extractor')

// TODO: Add a test around NULL Car id bug for pump first submissions

// Mock the pool
const mockQuery = jest.fn()
const mockRelease = jest.fn()
// Transactions check out a single client; give it the same jest.fn() so
// existing assertions on mockQuery keep working for both call styles.
const mockClient = { query: mockQuery, release: mockRelease }
const mockPool = {
	query: mockQuery,
	connect: jest.fn(async () => mockClient),
}
pg.Pool.mockImplementation(() => mockPool)

const {
	app,
	findBestMatchingCar,
	capitalize,
	numberWithCommas,
	formatPhoneNumber,
} = require('./index')

const WEBHOOK_PATH = '/webhooks/twilio'

// Sign a webhook body the way Twilio does, so tests exercise the real check
// instead of a bypass. https://www.twilio.com/docs/usage/security
function twilioSignature(payload, path = WEBHOOK_PATH) {
	let data = process.env.TWILIO_WEBHOOK_BASE_URL + path
	for (const key of Object.keys(payload).sort()) {
		data += key + payload[key]
	}
	return crypto
		.createHmac('sha1', process.env.TWILIO_API_TOKEN)
		.update(Buffer.from(data, 'utf-8'))
		.digest('base64')
}

function signedPost(payload) {
	return request(app)
		.post(WEBHOOK_PATH)
		.type('form')
		.set('X-Twilio-Signature', twilioSignature(payload))
		.send(payload)
}

describe('Server endpoints', () => {
	beforeEach(() => {
		jest.clearAllMocks()
	})

	describe('GET /foo', () => {
		it('should return "Hiiiii"', async () => {
			const response = await request(app).get('/foo')

			expect(response.status).toBe(200)
			expect(response.text).toBe('Hiiiii')
		})
	})

	describe('GET /', () => {
		it('should return homepage HTML', async () => {
			const response = await request(app).get('/')

			expect(response.status).toBe(200)
			expect(response.text).toContain('Track you gas mileage')
			expect(response.text).toContain('(906) 256-6929')
		})
	})

	describe('POST /webhooks/twilio', () => {
		const mockTwilioPayload = {
			From: '+15551234567',
			MediaUrl0: 'https://api.twilio.com/image.jpg',
		}

		beforeEach(() => {
			// Mock axios response for image download
			axios.request.mockResolvedValue({
				data: Buffer.from('fake-image-data'),
			})
		})

		// TODO Implement
		// it('should process odometer image and create new record when no unbound pumps', async () => {
		// 	imageExtractor.classify.mockResolvedValue('ODOMETER')
		// 	imageExtractor.extractMileage.mockResolvedValue(125432.7)

		// 	// Mock findBestMatchingCar to return a car ID
		// 	jest.spyOn(require('./index'), 'findBestMatchingCar')
		// 		.mockResolvedValueOnce('car-123')

		// 	// Mock no unbound pumps found
		// 	mockQuery.mockResolvedValueOnce({ rows: [] })
		// 	// Mock successful insert
		// 	mockQuery.mockResolvedValueOnce({ rows: [] })

		// 	const response = await request(app)
		// 		.post('/webhooks/twilio')
		// 		.send(mockTwilioPayload)

		// 	expect(response.status).toBe(200)
		// 	expect(response.text).toContain('Thanks for the odometer pic, send the pump!')
		// })

		it('should process pump image and create new record when no unbound odometers', async () => {
			imageExtractor.classify.mockResolvedValue('PUMP')
			imageExtractor.extractGallons.mockResolvedValue(12.45)

			// Mock no unbound odometers found
			mockQuery.mockResolvedValueOnce({ rows: [] })
			// Mock successful insert
			mockQuery.mockResolvedValueOnce({ rows: [] })

			const response = await signedPost(mockTwilioPayload)

			expect(response.status).toBe(200)
			expect(response.text).toContain(
				'Thanks for the pump pic 😉 send the odometer!'
			)
			expect(mockQuery).toHaveBeenCalledWith(
				"SELECT id, car_id FROM images WHERE class = 'odometer' AND fueling_id IS NULL AND phone_number = $1 ORDER BY inserted_at desc LIMIT 1",
				['+15551234567']
			)
			expect(mockQuery).toHaveBeenCalledWith(
				'INSERT INTO images (class, gallons, phone_number) VALUES ($1, $2, $3)',
				['pump', 12.45, '+15551234567']
			)
		})

		it('should assign the same car_id to both pump and odometer when pump comes first', async () => {
			// Step 1: Submit pump image first
			imageExtractor.classify.mockResolvedValueOnce('PUMP')
			imageExtractor.extractGallons.mockResolvedValueOnce(12.5)

			// Mock: no unbound odometers found
			mockQuery.mockResolvedValueOnce({ rows: [] })
			// Mock: insert pump record succeeds
			mockQuery.mockResolvedValueOnce({ rowCount: 1 })

			await signedPost(mockTwilioPayload).expect(200)

			// Verify pump was inserted without car_id
			expect(mockQuery).toHaveBeenCalledWith(
				'INSERT INTO images (class, gallons, phone_number) VALUES ($1, $2, $3)',
				['pump', 12.5, '+15551234567']
			)

			// Step 2: Submit odometer image
			jest.clearAllMocks()

			imageExtractor.classify.mockResolvedValueOnce('ODOMETER')
			imageExtractor.extractMileage.mockResolvedValueOnce(50000)

			const expectedCarId = 123
			// Mock findBestMatchingCar - single car scenario
			mockQuery.mockResolvedValueOnce({ rows: [{ id: expectedCarId }] })

			// Mock: find unbound pump (this is the bug scenario)
			mockQuery.mockResolvedValueOnce({
				rows: [{ id: 456, car_id: null }],
			})
			// Mock: insert odometer record
			mockQuery.mockResolvedValueOnce({ rowCount: 1 })
			// Mock: update pump record
			mockQuery.mockResolvedValueOnce({ rowCount: 1 })

			await signedPost(mockTwilioPayload).expect(200)

			// Verify odometer was inserted with correct car_id
			expect(mockQuery).toHaveBeenCalledWith(
				'INSERT INTO images (class, mileage, fueling_id, phone_number, car_id) VALUES ($1, $2, $3, $4, $5)',
				[
					'odometer',
					50000,
					expect.any(String),
					'+15551234567',
					expectedCarId,
				]
			)

			expect(mockQuery).toHaveBeenCalledWith(
				'UPDATE images SET fueling_id = $1, car_id = $2 WHERE id = $3',
				[expect.any(String), expectedCarId, 456]
			)
		})

		it('should write the pairing inside a transaction', async () => {
			imageExtractor.classify.mockResolvedValue('PUMP')
			imageExtractor.extractGallons.mockResolvedValue(12.5)
			// An unbound odometer exists, so this fills the pairing branch
			mockQuery.mockResolvedValue({ rows: [{ id: 99, car_id: 7 }] })

			await signedPost(mockTwilioPayload)

			expect(mockQuery).toHaveBeenCalledWith('BEGIN')
			expect(mockQuery).toHaveBeenCalledWith('COMMIT')
			expect(mockRelease).toHaveBeenCalled()
		})

		it('should roll back rather than orphan a fueling_id', async () => {
			imageExtractor.classify.mockResolvedValue('PUMP')
			imageExtractor.extractGallons.mockResolvedValue(12.5)
			// The INSERT lands, the UPDATE fails -- previously this left one
			// row holding a fueling_id its partner never got.
			mockQuery.mockImplementation(async (sql) => {
				if (sql.startsWith('UPDATE')) {
					throw new Error('connection lost mid-pair')
				}
				return { rows: [{ id: 99, car_id: 7 }] }
			})

			const response = await signedPost(mockTwilioPayload)

			expect(mockQuery).toHaveBeenCalledWith('ROLLBACK')
			expect(mockQuery).not.toHaveBeenCalledWith('COMMIT')
			// connection returned to the pool even on the failure path
			expect(mockRelease).toHaveBeenCalled()
			expect(response.text).toContain('something went wrong on our end')
		})

		it('should reply instead of crashing when OpenAI fails', async () => {
			// A 429 from OpenAI used to reject unhandled, killing the process
			// before any reply was sent and letting systemd restart it.
			const err = new Error('Request failed with status code 429')
			err.response = {
				status: 429,
				data: { error: { code: 'insufficient_quota' } },
			}
			imageExtractor.classify.mockRejectedValue(err)

			const response = await signedPost(mockTwilioPayload)

			expect(response.status).toBe(200)
			expect(response.text).toContain('something went wrong on our end')
		})

		it('should send valid TwiML with an XML content type', async () => {
			imageExtractor.classify.mockResolvedValue('PUMP')
			imageExtractor.extractGallons.mockResolvedValue(12.45)
			mockQuery.mockResolvedValue({ rows: [] })

			const response = await signedPost(mockTwilioPayload)

			expect(response.headers['content-type']).toContain('xml')
			// The declaration must be the first byte or the document is invalid
			expect(response.text.startsWith('<?xml version="1.0"')).toBe(true)
		})

		describe('both images in one MMS', () => {
			const bothPayload = {
				From: '+15551234567',
				NumMedia: '2',
				MediaUrl0: 'https://api.twilio.com/pump.jpg',
				MediaUrl1: 'https://api.twilio.com/odo.jpg',
			}

			beforeEach(() => {
				imageExtractor.classify
					.mockResolvedValueOnce('PUMP')
					.mockResolvedValueOnce('ODOMETER')
				imageExtractor.extractGallons.mockResolvedValue(12.5)
				imageExtractor.extractMileage.mockResolvedValue(50321)
			})

			it('should fetch every attachment, not just the first', async () => {
				mockQuery.mockResolvedValue({ rows: [{ id: 1 }] })

				await signedPost(bothPayload)

				expect(axios.request).toHaveBeenCalledTimes(2)
				expect(axios.request).toHaveBeenCalledWith(
					expect.objectContaining({
						url: 'https://api.twilio.com/pump.jpg',
					})
				)
				expect(axios.request).toHaveBeenCalledWith(
					expect.objectContaining({
						url: 'https://api.twilio.com/odo.jpg',
					})
				)
			})

			it('should write both rows under one fueling_id', async () => {
				mockQuery.mockResolvedValue({ rows: [{ id: 1 }] })

				const response = await signedPost(bothPayload)

				const inserts = mockQuery.mock.calls.filter(([sql]) =>
					sql.startsWith('INSERT INTO images')
				)
				expect(inserts).toHaveLength(2)
				// Same fueling_id on both halves
				const [odoInsert, pumpInsert] = inserts
				expect(odoInsert[1][2]).toBe(pumpInsert[1][2])
				expect(odoInsert[1][0]).toBe('odometer')
				expect(pumpInsert[1][0]).toBe('pump')
				// Assert the outcome, not the wording, so reply copy can be
				// reworded without breaking this
				expect(response.text).toContain('View results at')
			})

			it('should pair the two directly instead of searching history', async () => {
				mockQuery.mockResolvedValue({ rows: [{ id: 1 }] })

				await signedPost(bothPayload)

				// A stale unpaired row from a past fill-up must not be consulted
				expect(mockQuery).not.toHaveBeenCalledWith(
					expect.stringContaining('fueling_id IS NULL'),
					expect.anything()
				)
				expect(mockQuery).toHaveBeenCalledWith('BEGIN')
				expect(mockQuery).toHaveBeenCalledWith('COMMIT')
			})

			it('should fall back to one-at-a-time for two of the same kind', async () => {
				imageExtractor.classify.mockReset()
				imageExtractor.classify.mockResolvedValue('PUMP')
				mockQuery.mockResolvedValue({ rows: [] })

				const response = await signedPost(bothPayload)

				const inserts = mockQuery.mock.calls.filter(([sql]) =>
					sql.startsWith('INSERT INTO images')
				)
				expect(inserts).toHaveLength(2)
				expect(
					inserts.every(([, params]) => params[0] === 'pump')
				).toBe(true)
				expect(response.text).toContain('send the odometer')
			})

			it('should still process a good image when the other fails', async () => {
				axios.request.mockReset()
				// First attachment 404s through every retry, second succeeds
				axios.request.mockRejectedValueOnce(new Error('gone'))
				axios.request.mockRejectedValueOnce(new Error('gone'))
				axios.request.mockRejectedValueOnce(new Error('gone'))
				axios.request.mockResolvedValue({
					status: 200,
					headers: {},
					data: Buffer.from('img'),
				})
				imageExtractor.classify.mockReset()
				imageExtractor.classify.mockResolvedValue('PUMP')
				mockQuery.mockResolvedValue({ rows: [] })

				const response = await signedPost(bothPayload)

				expect(response.text).toContain('send the odometer')
			})
		})

		describe('texted corrections', () => {
			const textPayload = (body) => ({
				From: '+15551234567',
				Body: body,
			})
			// Last two odometer readings, most recent first
			const odometerHistory = (...mileages) => ({
				rows: mileages.map((mileage) => ({ mileage: mileage })),
			})

			it('should read a small bare number as gallons', async () => {
				mockQuery.mockResolvedValueOnce(odometerHistory(127450, 127100))
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 42, mileage: null, gallons: '11.200' }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('12.5'))

				expect(response.text).toContain('Updated gallons to 12.5')
				expect(mockQuery).toHaveBeenCalledWith(
					'UPDATE images SET gallons = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
					[12.5, 42]
				)
				// A text message must never trigger a media fetch
				expect(axios.request).not.toHaveBeenCalled()
			})

			it('should correct the last odometer when named explicitly', async () => {
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 7, mileage: 50000, gallons: null }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('mileage 50,321'))

				expect(response.text).toContain(
					'Updated mileage to 50321 (was 50000)'
				)
				expect(mockQuery).toHaveBeenCalledWith(
					'UPDATE images SET mileage = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
					[50321, 7]
				)
			})

			it('should read a large bare number as mileage', async () => {
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 7, mileage: 50000, gallons: null }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('50321'))

				expect(response.text).toContain('Updated mileage to 50321')
				expect(mockQuery).toHaveBeenCalledWith(
					'UPDATE images SET mileage = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
					[50321, 7]
				)
			})

			it('should split gallons from mileage at the tank-size bound', async () => {
				// 200 is the largest plausible tank, so it reads as gallons...
				mockQuery.mockResolvedValue({
					rows: [{ id: 1, mileage: null, gallons: null }],
				})
				await signedPost(textPayload('200'))
				expect(mockQuery).toHaveBeenCalledWith(
					'SELECT id, mileage, gallons FROM images WHERE phone_number = $1 AND class = $2 ORDER BY inserted_at DESC LIMIT 1',
					['+15551234567', 'pump']
				)

				// ...and one more can only be an odometer
				jest.clearAllMocks()
				mockQuery.mockResolvedValue({
					rows: [{ id: 1, mileage: null, gallons: null }],
				})
				await signedPost(textPayload('201'))
				expect(mockQuery).toHaveBeenCalledWith(
					'SELECT id, mileage, gallons FROM images WHERE phone_number = $1 AND class = $2 ORDER BY inserted_at DESC LIMIT 1',
					['+15551234567', 'odometer']
				)
			})

			it('should explain itself when there is no matching photo', async () => {
				mockQuery.mockResolvedValue({ rows: [] })

				const response = await signedPost(textPayload('12.5'))

				expect(response.text).toContain("haven't sent a pump photo")
			})

			it('should read a small number as mileage for a nearly-new car', async () => {
				// Odometer history sits below tank size, so the magnitude rule
				// alone would have called this gallons.
				mockQuery.mockResolvedValueOnce(odometerHistory(150, 120))
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 3, mileage: 150, gallons: null }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('155'))

				expect(response.text).toContain('Updated mileage to 155')
			})

			it('should still read gallons as gallons for a nearly-new car', async () => {
				// Same history, but 12.5 is below the previous reading
				mockQuery.mockResolvedValueOnce(odometerHistory(150, 120))
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 9, mileage: null, gallons: null }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('12.5'))

				expect(response.text).toContain('Updated gallons to 12.5')
			})

			it('should not trust a single reading as an anchor', async () => {
				// The only odometer on file is the one being corrected, so a
				// first fill-up at 8 miles must not make "12.5" mileage.
				mockQuery.mockResolvedValueOnce(odometerHistory(8))
				mockQuery.mockResolvedValueOnce({
					rows: [{ id: 9, mileage: null, gallons: null }],
				})
				mockQuery.mockResolvedValueOnce({ rowCount: 1 })

				const response = await signedPost(textPayload('12.5'))

				expect(response.text).toContain('Updated gallons to 12.5')
			})

			it('should reply with help for non-corrections, including START', async () => {
				const response = await signedPost(textPayload('START'))

				expect(response.text).toContain('Send a photo of your gas pump')
				expect(mockQuery).not.toHaveBeenCalled()
			})

			it('should reject an out-of-range reading without writing', async () => {
				const response = await signedPost(textPayload('gallons 5000'))

				expect(response.text).toContain(
					"doesn't look like a valid gallons reading"
				)
				expect(mockQuery).not.toHaveBeenCalled()
			})
		})

		describe('request signature validation', () => {
			it('should reject a request with no signature', async () => {
				const response = await request(app)
					.post(WEBHOOK_PATH)
					.type('form')
					.send(mockTwilioPayload)

				expect(response.status).toBe(403)
				expect(axios.request).not.toHaveBeenCalled()
				expect(mockQuery).not.toHaveBeenCalled()
			})

			it('should reject a request with an invalid signature', async () => {
				const response = await request(app)
					.post(WEBHOOK_PATH)
					.type('form')
					.set('X-Twilio-Signature', 'PMPqcTHFyPGxkI9Bx8Wt0Bx3Zqs=')
					.send(mockTwilioPayload)

				expect(response.status).toBe(403)
				expect(axios.request).not.toHaveBeenCalled()
				expect(mockQuery).not.toHaveBeenCalled()
			})

			it('should reject a signature computed for a different host', async () => {
				// The api./apex mixup that took production down: Twilio signed
				// https://api.textmpg.com/... while the server reconstructed
				// https://textmpg.com/... and every request 403'd.
				let data = 'https://wrong-host.example.com' + WEBHOOK_PATH
				for (const key of Object.keys(mockTwilioPayload).sort()) {
					data += key + mockTwilioPayload[key]
				}
				const signature = crypto
					.createHmac('sha1', process.env.TWILIO_API_TOKEN)
					.update(Buffer.from(data, 'utf-8'))
					.digest('base64')

				const response = await request(app)
					.post(WEBHOOK_PATH)
					.type('form')
					.set('X-Twilio-Signature', signature)
					.send(mockTwilioPayload)

				expect(response.status).toBe(403)
			})

			it('should reject a signature valid for a different body', async () => {
				// Signature is genuine, but the body has been swapped for one
				// pointing at an attacker-controlled media URL.
				const signature = twilioSignature(mockTwilioPayload)
				const response = await request(app)
					.post(WEBHOOK_PATH)
					.type('form')
					.set('X-Twilio-Signature', signature)
					.send({
						From: '+15551234567',
						MediaUrl0: 'http://attacker.example.com/evil.jpg',
					})

				expect(response.status).toBe(403)
				expect(axios.request).not.toHaveBeenCalled()
			})
		})

		describe('media URL allowlist', () => {
			it.each([
				['http://attacker.example.com/evil.jpg', 'foreign host'],
				['http://169.254.169.254/metadata/v1/', 'cloud metadata'],
				['http://api.twilio.com/image.jpg', 'plaintext http'],
				[
					'https://api.twilio.com.attacker.example.com/x',
					'suffix host',
				],
				['file:///etc/passwd', 'non-http scheme'],
			])('should refuse to fetch %s (%s)', async (mediaUrl) => {
				const payload = { From: '+15551234567', MediaUrl0: mediaUrl }

				const response = await signedPost(payload)

				// Credentials must never reach a non-Twilio host
				expect(axios.request).not.toHaveBeenCalled()
				expect(response.status).toBe(200)
				expect(response.text).toContain("couldn't retrieve your image")
			})

			it('should not attempt a media fetch when there is no media', async () => {
				// Superseded by texted corrections: a bodyless message is now
				// routed to the correction handler, not treated as a failed
				// image download.
				const response = await signedPost({ From: '+15551234567' })

				expect(axios.request).not.toHaveBeenCalled()
				expect(response.text).toContain('Send a photo of your gas pump')
			})

			it('should send credentials only to api.twilio.com', async () => {
				imageExtractor.classify.mockResolvedValue('OTHER')

				await signedPost(mockTwilioPayload)

				expect(axios.request).toHaveBeenCalledWith(
					expect.objectContaining({
						url: 'https://api.twilio.com/image.jpg',
						auth: expect.objectContaining({
							password: 'test-token',
						}),
					})
				)
			})

			it('should drop credentials when following a redirect', async () => {
				imageExtractor.classify.mockResolvedValue('OTHER')
				// Twilio redirects media to a pre-signed CDN URL needing no auth
				axios.request.mockReset()
				axios.request.mockResolvedValueOnce({
					status: 307,
					headers: {
						location: 'https://media.twiliocdn.com/signed.jpg',
					},
					data: Buffer.from(''),
				})
				axios.request.mockResolvedValueOnce({
					status: 200,
					headers: {},
					data: Buffer.from('fake-image-data'),
				})

				await signedPost(mockTwilioPayload)

				expect(axios.request).toHaveBeenCalledTimes(2)
				const redirectCall = axios.request.mock.calls[1][0]
				expect(redirectCall.url).toBe(
					'https://media.twiliocdn.com/signed.jpg'
				)
				expect(redirectCall.auth).toBeUndefined()
			})
		})

		// 	it('should match odometer with existing pump', async () => {
		// 		imageExtractor.classify.mockResolvedValue('ODOMETER')
		// 		imageExtractor.extractMileage.mockResolvedValue(125500)

		// 		// Mock existing unbound pump
		// 		mockQuery.mockResolvedValueOnce({
		// 			rows: [{ id: 'pump-123', car_id: 'car-456' }]
		// 		})
		// 		// Mock successful inserts/updates
		// 		mockQuery.mockResolvedValue({ rows: [] })

		// 		const findBestMatchingCarSpy = jest.spyOn(require('./index'), 'findBestMatchingCar')
		// 			.mockResolvedValue('car-456')

		// 		const response = await request(app)
		// 			.post('/webhooks/twilio')
		// 			.send(mockTwilioPayload)

		// 		expect(response.status).toBe(200)
		// 		expect(response.text).toContain('Matched odometer with the pump')
		// 		expect(mockQuery).toHaveBeenCalledTimes(3) // SELECT + INSERT + UPDATE
		// 	})
		// })

		// describe('GET /:phoneNumber', () => {
		// 	it('should return 404 for empty phone number', async () => {
		// 		const response = await request(app).get('/')

		// 		expect(response.status).toBe(200) // This is the homepage, not the phone number endpoint
		// 	})

		// 	it('should return 404 when no data found', async () => {
		// 		mockQuery
		// 			.mockResolvedValueOnce({ rows: [] }) // First query
		// 			.mockResolvedValueOnce({ rows: [] }) // Second query

		// 		const response = await request(app).get('/15551234567')

		// 		expect(response.status).toBe(404)
		// 		expect(response.text).toContain('Unable to find mileage for 15551234567')
		// 	})

		// 	it('should display mileage data when found', async () => {
		// 		const mockData = [
		// 			{
		// 				id: 1,
		// 				class: 'pump',
		// 				mileage: null,
		// 				gallons: 12.5,
		// 				fueling_id: 'fuel-123',
		// 				phone_number: '+15551234567',
		// 				car_id: 'car-456',
		// 				make: 'Toyota',
		// 				model: 'Camry',
		// 				year: 2020
		// 			},
		// 			{
		// 				id: 2,
		// 				class: 'odometer',
		// 				mileage: 125000,
		// 				gallons: null,
		// 				fueling_id: 'fuel-123',
		// 				phone_number: '+15551234567',
		// 				car_id: 'car-456',
		// 				make: 'Toyota',
		// 				model: 'Camry',
		// 				year: 2020
		// 			}
		// 		]

		// 		mockQuery.mockResolvedValueOnce({ rows: mockData })

		// 		const response = await request(app).get('/15551234567')

		// 		expect(response.status).toBe(200)
		// 		expect(response.text).toContain('Mileage Report')
		// 		expect(response.text).toContain('2020 Toyota Camry')
		// 		expect(response.text).toContain('(555) 123-4567')
		// 	})
	})

	describe('GET /:phoneNumber', () => {
		const row = (over) => ({
			phone_number: '+15551234567',
			car_id: 7,
			make: 'Honda',
			model: 'Civic',
			year: 2015,
			mileage: null,
			gallons: null,
			inserted_at: '2025-01-01T00:00:00Z',
			...over,
		})

		it('should render despite an orphaned fueling row', async () => {
			mockQuery.mockResolvedValueOnce({
				rows: [
					row({
						id: 1,
						class: 'odometer',
						mileage: 1000,
						fueling_id: 'f1',
					}),
					row({
						id: 2,
						class: 'pump',
						gallons: '10.000',
						fueling_id: 'f1',
					}),
					row({
						id: 3,
						class: 'odometer',
						mileage: 1300,
						fueling_id: 'f2',
					}),
					row({
						id: 4,
						class: 'pump',
						gallons: '10.000',
						fueling_id: 'f2',
					}),
					// Orphan: a pump whose odometer partner never landed. This
					// used to throw a TypeError and take the process down.
					row({
						id: 5,
						class: 'pump',
						gallons: '9.000',
						fueling_id: 'f3',
					}),
				],
			})

			const response = await request(app).get('/15551234567')

			expect(response.status).toBe(200)
			expect(response.text).toContain('Honda')
			// 300 miles on 10 gallons; the orphan is skipped, not rendered
			expect(response.text).toContain('MPG: 30')
		})

		it('should return 500 rather than crash when the query fails', async () => {
			mockQuery.mockRejectedValue(new Error('db is down'))

			const response = await request(app).get('/15551234567')

			expect(response.status).toBe(500)
		})
	})
})

// describe('Utility functions', () => {
// 	describe('capitalize', () => {
// 		it('should capitalize first letter', () => {
// 			expect(capitalize('hello')).toBe('Hello')
// 			expect(capitalize('WORLD')).toBe('WORLD')
// 			expect(capitalize('')).toBe('')
// 		})
// 	})

// 	describe('numberWithCommas', () => {
// 		it('should format numbers with commas', () => {
// 			expect(numberWithCommas(1234)).toBe('1,234')
// 			expect(numberWithCommas(1234567)).toBe('1,234,567')
// 			expect(numberWithCommas(123)).toBe('123')
// 		})
// 	})

// 	describe('formatPhoneNumber', () => {
// 		it('should format 10-digit phone numbers', () => {
// 			expect(formatPhoneNumber('5551234567')).toBe('(555) 123-4567')
// 			expect(formatPhoneNumber('123')).toBe(null)
// 		})
// 	})
// })

// describe('findBestMatchingCar', () => {
// 	beforeEach(() => {
// 		jest.clearAllMocks()
// 	})

// 	it('should return single car when only one exists', async () => {
// 		mockQuery.mockResolvedValueOnce({
// 			rows: [{ id: 1 }]
// 		})

// 		const result = await findBestMatchingCar('+15551234567', 125000)

// 		expect(result).toBe(1)
// 	})

// 	it('should throw error when no cars found', async () => {
// 		mockQuery.mockResolvedValueOnce({ rows: [] })

// 		await expect(findBestMatchingCar('+15551234567', 125000))
// 			.rejects.toThrow('No cars found for this phone number')
// 	})

// 	it('should find closest car by mileage difference', async () => {
// 		// Mock multiple cars
// 		mockQuery.mockResolvedValueOnce({
// 			rows: [{ id: 'car-1' }, { id: 'car-2' }]
// 		})

// 		// Mock last odometer readings for each car
// 		mockQuery
// 			.mockResolvedValueOnce({ rows: [{ mileage: 120000 }] }) // car-1: 5000 miles away
// 			.mockResolvedValueOnce({ rows: [{ mileage: 124500 }] }) // car-2: 500 miles away

// 		const result = await findBestMatchingCar('+15551234567', 125000)

// 		expect(result).toBe('car-2') // Closer match
// 	})
// })
