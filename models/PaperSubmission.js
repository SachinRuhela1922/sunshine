const mongoose = require("mongoose");

// ==========================================
// PAPER SUBMIT
// Exam ki copy (answer sheet) kis student ne submit ki ya nahi.
// Ek document = ek class + ek exam (Unit 1 / Half Yearly ...) + ek subject
// ==========================================

const recordSchema = new mongoose.Schema(
    {
        studentMongoId: {
            type: mongoose.Schema.Types.ObjectId,
            required: true
        },

        status: {
            type: String,
            enum: ["YES", "NO"],
            required: true
        }
    },
    {
        _id: false
    }
);

const paperSubmissionSchema = new mongoose.Schema(
    {
        exam: {
            type: String,
            required: true,
            trim: true
        },

        className: {
            type: String,
            required: true,
            trim: true
        },

        subject: {
            type: String,
            required: true,
            trim: true
        },

        // "YYYY-MM-DD" (admit card jaisa)
        date: {
            type: String,
            default: ""
        },

        records: [recordSchema],

        updatedBy: {
            type: String,
            default: ""
        }
    },
    {
        timestamps: true
    }
);

paperSubmissionSchema.index(
    { exam: 1, className: 1, subject: 1 },
    { unique: true }
);

module.exports = mongoose.model(
    "PaperSubmission",
    paperSubmissionSchema,
    "papersubmissions"
);
