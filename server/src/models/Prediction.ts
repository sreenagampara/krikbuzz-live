import mongoose, { type HydratedDocument, type InferSchemaType } from 'mongoose';

export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'] as const;
export const PREDICTION_STATUSES = ['submitted', 'scored', 'cancelled'] as const;

const predictionSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    cycle: {
      type: Number,
      required: true,
      min: 1,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    over: {
      type: Number,
      required: true,
      min: 1,
    },
    bucket: {
      type: String,
      enum: [...PREDICTION_BUCKETS],
      required: true,
    },
    points: {
      type: Number,
      enum: [0, 3, 10],
      required: true,
      default: 0,
    },
    status: {
      type: String,
      enum: [...PREDICTION_STATUSES],
      required: true,
      default: 'submitted',
    },
    actualBucket: {
      type: String,
      enum: [...PREDICTION_BUCKETS, null],
      default: null,
    },
    scoredAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

predictionSchema.index({ matchId: 1, cycle: 1, innings: 1, over: 1, userId: 1 }, { unique: true });
predictionSchema.index({ matchId: 1, userId: 1 });

export type Prediction = InferSchemaType<typeof predictionSchema>;
export type PredictionDocument = HydratedDocument<Prediction>;
export const PredictionModel = mongoose.model('Prediction', predictionSchema);
