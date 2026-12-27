import mongoose, { type HydratedDocument, type InferSchemaType } from 'mongoose';

const matchSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    teamA: {
      type: String,
      required: true,
      trim: true,
    },
    teamB: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['scheduled', 'live'],
      required: true,
      default: 'scheduled',
    },
    currentInnings: {
      type: Number,
      enum: [1, 2],
      required: true,
      default: 1,
    },
    cycle: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    runs: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    wickets: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    legalBalls: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    runRate: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    lastSeq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    simulatorRunning: {
      type: Boolean,
      required: true,
      default: false,
    },
  },
  { timestamps: true },
);

export type Match = InferSchemaType<typeof matchSchema>;
export type MatchDocument = HydratedDocument<Match>;
export const MatchModel = mongoose.model('Match', matchSchema);
