'use strict'

process.env.TWILIO_API_TOKEN = 'test-token'
process.env.DB_PASSWORD = 'test-password'
process.env.OPENAI_API_KEY = 'test-key'
process.env.SUPPRESS_WEBHOOK_FORWARDING = 'true'

const request = require('supertest')
const express = require('express')

jest.mock('axios')
jest.mock('pg')
jest.mock('./image-extractor')

const axios = require('axios')
const pg = require('pg')
const imageExtractor = require('./image-extractor')

// TODO: Add a test around NULL Car id bug for pump first submissions

// Mock the pool
const mockQuery = jest.fn()
const mockPool = {
	query: mockQuery,
}
pg.Pool.mockImplementation(() => mockPool)

const {
	app,
	findBestMatchingCar,
	capitalize,
	numberWithCommas,
	formatPhoneNumber,
} = require('./index')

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

			const response = await request(app)
				.post('/webhooks/twilio')
				.send(mockTwilioPayload)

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

			await request(app)
				.post('/webhooks/twilio')
				.send(mockTwilioPayload)
				.expect(200)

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

			await request(app)
				.post('/webhooks/twilio')
				.send(mockTwilioPayload)
				.expect(200)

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
