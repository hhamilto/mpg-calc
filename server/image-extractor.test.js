'use strict'

process.env.TWILIO_API_TOKEN = 'test-token'
process.env.DB_PASSWORD = 'test-password'
process.env.OPENAI_API_KEY = 'test-key'
process.env.SUPPRESS_WEBHOOK_FORWARDING = 'true'

const axios = require('axios')
const imageExtractor = require('./image-extractor')

jest.mock('axios')

describe('image-extractor', () => {
	const mockImageUrl = 'https://example.com/image.jpg'

	beforeEach(() => {
		jest.clearAllMocks()
	})

	describe('classify', () => {
		it('should return PUMP when OpenAI responds with PUMP', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: 'PUMP' } }],
				},
			})

			const result = await imageExtractor.classify(mockImageUrl)

			expect(result).toBe('PUMP')
			expect(axios.request).toHaveBeenCalledWith({
				method: 'post',
				url: 'https://api.openai.com/v1/chat/completions',
				headers: {
					'Content-Type': 'application/json',
					Authorization: 'Bearer test-key',
				},
				data: expect.objectContaining({
					model: 'gpt-4o',
					max_tokens: 300,
				}),
			})
		})

		it('should return ODOMETER when OpenAI responds with DASHBOARD', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: 'DASHBOARD' } }],
				},
			})

			const result = await imageExtractor.classify(mockImageUrl)

			expect(result).toBe('ODOMETER')
		})

		it('should return OTHER for unrecognized responses', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: 'UNKNOWN' } }],
				},
			})

			const result = await imageExtractor.classify(mockImageUrl)

			expect(result).toBe('OTHER')
		})
	})

	describe('extractGallons', () => {
		it('should extract numeric value from OpenAI response', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: '12.345 gallons' } }],
				},
			})

			const result = await imageExtractor.extractGallons(mockImageUrl)

			expect(result).toBe(12.345)
		})

		it('should handle response with only numbers', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: '8.50' } }],
				},
			})

			const result = await imageExtractor.extractGallons(mockImageUrl)

			expect(result).toBe(8.5)
		})

		it('should strip non-numeric characters except decimal', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: ' 15.25 gallons' } }],
				},
			})

			const result = await imageExtractor.extractGallons(mockImageUrl)

			expect(result).toBe(15.25)
		})
	})

	describe('extractMileage', () => {
		it('should extract mileage from OpenAI response', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: '125,432 miles' } }],
				},
			})

			const result = await imageExtractor.extractMileage(mockImageUrl)

			expect(result).toBe(125432)
		})

		it('should handle simple numeric response', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [{ message: { content: '98765' } }],
				},
			})

			const result = await imageExtractor.extractMileage(mockImageUrl)

			expect(result).toBe(98765)
		})

		it('should strip all non-numeric characters', async () => {
			axios.request.mockResolvedValue({
				data: {
					choices: [
						{
							message: {
								content:
									'The odometer shows 67,890.5 miles total',
							},
						},
					],
				},
			})

			const result = await imageExtractor.extractMileage(mockImageUrl)

			expect(result).toBe(67890.5)
		})
	})

	describe('constants', () => {
		it('should export PUMP constant', () => {
			expect(imageExtractor.PUMP).toBe('PUMP')
		})

		it('should export ODOMETER constant', () => {
			expect(imageExtractor.ODOMETER).toBe('ODOMETER')
		})
	})
})
