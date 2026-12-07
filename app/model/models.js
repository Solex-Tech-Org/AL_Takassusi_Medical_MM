sap.ui.define(["sap/ui/model/json/JSONModel"], function (JSONModel) {
    "use strict";
    const localToday = () => {
        const date = new Date();
        return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    };
    return {
        // شاشة سجل المعاملات (فلاتر Transaction ID / Date)
        createSessionsModel: () => new JSONModel({ canClear: false, busy: false, Sessions: [], FilteredSessions: [] }),
        // صفحة اختيار الفترة (From / To)
        createPeriodModel: () => new JSONModel({ canClear: false, busy: false }),
        // صفحة الـ Filters + Cases
        createCaseModel: () => new JSONModel({
            busy: false, periodText: "", selectedCount: 0, selectedText: "", canClearFilters: false,
            canPostSelected: false, canCancelSelected: false,
            HospitalFilter: "", ModalityFilter: "", Hospitals: [], Modalities: []
        }),
        createSharedModel: () => new JSONModel({
            mode: "Overview", ID: "", TransactionNo: "", TransactionStatus: "", isExisting: false,
            TransactionLocked: false, PostingDate: localToday(), Hospital: "", Modality: "",
            CostCenter: "", ProfitCenter: "", Plant: "", StorageLocation: "",
            Hospitals: [], Modalities: [], Assignments: [], Transactions: [], FilteredTransactions: [],
            TransactionFilter: "", PostingDateFilter: "", StatusFilter: "ALL", canClearSharedFilters: false,
            Items: [], MaterialDialogResults: [], MaterialDialogSelected: [],
            MaterialDialogMessage: "", MaterialDialogMessageType: "Information", MaterialDialogBusy: false,
            SelectedItemIDs: [], selectedCount: 0, selectedText: "", canPostSelected: false, canCancelSelected: false,
            ErrorMessage: "", busy: false, ClientRequestId: crypto.randomUUID()
        })
    };
});
