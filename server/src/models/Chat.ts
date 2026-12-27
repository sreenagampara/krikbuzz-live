import mongoose, { type HydratedDocument, type InferSchemaType } from 'mongoose';

const chatSchema = new mongoose.Schema(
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
    userName: {
      type: String,
      required: true,
      trim: true,
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

chatSchema.index({ matchId: 1, createdAt: -1, _id: -1 });

export type Chat = InferSchemaType<typeof chatSchema>;
export type ChatDocument = HydratedDocument<Chat>;
export const ChatModel = mongoose.model('Chat', chatSchema);
