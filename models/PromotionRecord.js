const mongoose = require("mongoose");

const promotionRecordSchema = new mongoose.Schema(
    {
        studentMongoId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Student",
            required: true,
            index: true
        },
        studentId: { type: String, default: "" },
        studentName: { type: String, required: true },
        admissionNumber: { type: String, default: "" },
        rollNumber: { type: String, default: "" },
        fatherName: { type: String, default: "" },
        motherName: { type: String, default: "" },
        phone: { type: String, default: "" },

        fromClass: { type: String, required: true },
        toClass: { type: String, required: true },
        action: {
            type: String,
            enum: ["promote", "demote"],
            default: "promote"
        },
        session: { type: String, default: "" },

        attendanceSummary: {
            totalDays: { type: Number, default: 0 },
            present: { type: Number, default: 0 },
            absent: { type: Number, default: 0 },
            holiday: { type: Number, default: 0 },
            percentage: { type: Number, default: 0 }
        },

        marksSummary: [
            {
                _id: false,
                exam: { type: String, default: "" },
                totalObtained: { type: Number, default: 0 },
                totalMax: { type: Number, default: 0 },
                percentage: { type: Number, default: 0 },
                subjects: [
                    {
                        _id: false,
                        subjectName: String,
                        maxMarks: Number,
                        obtainedMarks: Number,
                        status: String
                    }
                ]
            }
        ],

        feeSummary: {
            totalPaid: { type: Number, default: 0 },
            paymentCount: { type: Number, default: 0 },
            monthsPaid: { type: [String], default: [] }
        },

        promotedAt: { type: Date, default: Date.now }
    },
    { timestamps: true }
);

module.exports = mongoose.model("PromotionRecord", promotionRecordSchema);
