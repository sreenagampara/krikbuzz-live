import mongoose, { type HydratedDocument, type InferSchemaType } from 'mongoose';

const EXTRA_TYPES = ['wide', 'no-ball', 'bye', 'leg-bye'];
const WICKET_TYPES = [
  'bowled',
  'caught',
  'lbw',
  'stumped',
  'hit_wicket',
  'run_out',
  'retired_hurt',
  'obstructing_field',
  'other',
];

const ballSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      trim: true,
    },
    seq: {
      type: Number,
      required: true,
      min: 1,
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
    deliveryInOver: {
      type: Number,
      required: true,
      min: 1,
    },
    legalBallNumber: {
      type: Number,
      default: null,
      min: 1,
      max: 120,
    },
    batter: {
      type: String,
      required: true,
      trim: true,
    },
    bowler: {
      type: String,
      required: true,
      trim: true,
    },
    runsOffBat: {
      type: Number,
      required: true,
      min: 0,
    },
    extraType: {
      type: String,
      enum: [...EXTRA_TYPES, null],
      default: null,
    },
    extraRuns: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    totalRuns: {
      type: Number,
      required: true,
      min: 0,
    },
    isLegal: {
      type: Boolean,
      required: true,
    },
    isWicket: {
      type: Boolean,
      required: true,
      default: false,
    },
    wicketType: {
      type: String,
      enum: [...WICKET_TYPES, null],
      default: null,
    },
    playerOut: {
      type: String,
      default: null,
      trim: true,
    },
    isBoundary: {
      type: Boolean,
      required: true,
      default: false,
    },
    countsAsBowlerWicket: {
      type: Boolean,
      required: true,
      default: false,
    },
    commentary: {
      type: String,
      default: null,
    },
    commentaryStatus: {
      type: String,
      enum: ['pending', 'ready', 'failed'],
      required: true,
      default: 'pending',
    },
    commentaryAttempts: {
      type: Number,
      min: 0,
      max: 3,
      required: true,
      default: 0,
    },
  },
  { timestamps: true },
);

ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
ballSchema.index({ matchId: 1, commentaryStatus: 1, seq: 1 });
ballSchema.index({ matchId: 1, cycle: 1, innings: 1, over: 1 });
ballSchema.index({ matchId: 1, cycle: 1, innings: 1, batter: 1 });

export type Ball = InferSchemaType<typeof ballSchema>;
export type BallDocument = HydratedDocument<Ball>;
export const BallModel = mongoose.model('Ball', ballSchema);
