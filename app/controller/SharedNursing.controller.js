sap.ui.define([
    "aaml/material/controller/BaseController",
    "aaml/material/model/models",
    "aaml/material/model/formatter",
    "sap/ui/core/Fragment",
    "sap/m/MessageBox",
    "sap/m/MessageToast"
], function (BaseController, models, formatter, Fragment, MessageBox, MessageToast) {
    "use strict";

    const SNAPSHOT_UNAVAILABLE = "—";
    const rowsFrom = result => Array.isArray(result) ? result : (result && (result.value || result.Items)) || [];
    const isLockedStatus = status => ["Posted", "Posting", "Blocked"].includes(String(status || ""));
    const isAllStatus = value => !String(value || "").trim() || String(value).trim().toUpperCase() === "ALL";

    return BaseController.extend("aaml.material.controller.SharedNursing", {
        formatter: formatter,

        onInit: async function () {
            const component = this.getOwnerComponent();
            const vm = component.getModel("sharedNursing") || models.createSharedModel();
            if (!component.getModel("sharedNursing")) component.setModel(vm, "sharedNursing");
            if (!vm.getProperty("/StatusFilter")) vm.setProperty("/StatusFilter", "ALL");
            this.getView().setModel(vm, "view");
            this._assignmentRequest = 0;
            const router = component.getRouter();
            this._isDetailView = !this.byId("sharedTransactionsTable");
            if (this._isDetailView) {
                router.getRoute("sharedNewTransaction").attachPatternMatched(this._onNewTransactionMatched, this);
                router.getRoute("sharedTransaction").attachPatternMatched(this._onTransactionMatched, this);
                await this._loadAssignments();
            } else {
                router.getRoute("sharedNursing").attachPatternMatched(this._onRouteMatched, this);
                await this._loadAssignments();
                await this._loadTransactions();
            }
        },

        _vm: function () { return this.getView().getModel("view"); },
        _rows: function (result) { return rowsFrom(result); },

        _onRouteMatched: function () {
            const vm = this._vm();
            vm.setProperty("/mode", "Overview");
            vm.setProperty("/ErrorMessage", "");
            this._loadTransactions();
        },

        _onNewTransactionMatched: function () {
            this._startNewTransaction();
        },

        _onTransactionMatched: async function (event) {
            const id = event.getParameter("arguments").id;
            if (!id) return this.getOwnerComponent().getRouter().navTo("sharedNursing", {}, true);

            const vm = this._vm();
            vm.setProperty("/mode", "Detail");
            vm.setProperty("/busy", true);
            vm.setProperty("/ErrorMessage", "");
            try {
                const detail = await this.callFunction("readSharedTransaction", { ID: id });
                this._setDetail(detail);
                await this._refreshAvailable();
            } catch (error) {
                vm.setProperty("/ErrorMessage", error.message || String(error));
                this.showError(error);
            } finally {
                vm.setProperty("/busy", false);
            }
        },

        _loadAssignments: async function () {
            const vm = this._vm();
            try {
                const assignments = this._rows(await this.callFunction("listNursingAssignments", {})).map(row => ({
                    Hospital: String(row.Hospital || "").trim(), Modality: String(row.Modality || "").trim(),
                    Plant: String(row.Plant || "").trim(), StorageLocation: String(row.StorageLocation || "").trim()
                }));
                vm.setProperty("/Assignments", assignments);
                const hospitals = [...new Set(assignments.map(row => row.Hospital).filter(Boolean))].sort();
                vm.setProperty("/Hospitals", hospitals.map(code => ({ key: code, text: code })));
            } catch (error) {
                vm.setProperty("/ErrorMessage", error.message || String(error));
            }
        },

        _loadTransactions: async function () {
            const vm = this._vm();
            if (vm.getProperty("/mode") !== "Detail") vm.setProperty("/mode", "Overview");
            vm.setProperty("/busy", true);
            try {
                const transactions = this._rows(await this.callFunction("listSharedTransactions", {})).map(row => ({
                    ...row,
                    SAPDocumentList: String(row.SAPDocuments || "")
                        .split(/\s*,\s*/)
                        .filter(Boolean)
                        .map(Document => ({ Document }))
                }));
                vm.setProperty("/Transactions", transactions);
                this._applyTransactionFilters();
            } catch (error) {
                vm.setProperty("/ErrorMessage", error.message || String(error));
                this.showError(error);
            } finally {
                vm.setProperty("/busy", false);
            }
        },

        onRefreshTransactions: function () { this._loadTransactions(); },

        onSharedFilterInput: function () {
            const vm = this._vm();
            const transactionFilter = (this.byId("sharedFilterTransactionNo").getValue() || "").trim();
            const postingDateFilter = this.byId("sharedFilterPostingDate").getValue() || "";
            const statusFilter = this.byId("sharedFilterStatus").getSelectedKey() || "ALL";
            vm.setProperty("/TransactionFilter", transactionFilter);
            vm.setProperty("/PostingDateFilter", postingDateFilter);
            vm.setProperty("/StatusFilter", statusFilter);
            vm.setProperty("/canClearSharedFilters", !!(transactionFilter || postingDateFilter || !isAllStatus(statusFilter)));
        },

        onSearchTransactions: function () {
            this.onSharedFilterInput();
            this._applyTransactionFilters();
        },

        _applyTransactionFilters: function () {
            const vm = this._vm();
            const transactionFilter = String(vm.getProperty("/TransactionFilter") || "").trim().toLowerCase();
            const postingDateFilter = String(vm.getProperty("/PostingDateFilter") || "").slice(0, 10);
            const statusFilter = String(vm.getProperty("/StatusFilter") || "ALL");
            const transactions = vm.getProperty("/Transactions") || [];
            const filtered = transactions.filter(row => {
                const searchableID = `${row.TransactionNo || ""} ${row.ID || ""}`.toLowerCase();
                const postingDate = String(row.PostingDate || "").slice(0, 10);
                return (!transactionFilter || searchableID.includes(transactionFilter))
                    && (!postingDateFilter || postingDate === postingDateFilter)
                    && (isAllStatus(statusFilter) || String(row.Status || "") === statusFilter);
            });
            vm.setProperty("/FilteredTransactions", filtered);
            const title = this.byId("sharedTransactionsTitle");
            if (title) title.setText(`${this.getText("sharedOverviewTitle")} (${filtered.length})`);
        },

        onClearSharedFilters: function (event) {
            this.byId("sharedFilterTransactionNo").setValue("");
            this.byId("sharedFilterPostingDate").setValue("");
            this.byId("sharedFilterStatus").setSelectedKey("ALL");
            this.onSharedFilterInput();
            this._applyTransactionFilters();
            const dom = event.getSource().getDomRef();
            if (dom && dom.blur) dom.blur();
            const inner = dom && dom.querySelector(".sapMBtnInner");
            if (inner && inner.blur) inner.blur();
        },

        onNewTransaction: function () {
            this.getOwnerComponent().getRouter().navTo("sharedNewTransaction");
        },

        _startNewTransaction: function () {
            const vm = this._vm();
            const date = new Date();
            const postingDate = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
            vm.setProperty("/mode", "Detail");
            vm.setProperty("/ID", "");
            vm.setProperty("/TransactionNo", this.getText("sharedNewTransaction"));
            vm.setProperty("/TransactionStatus", "Draft");
            vm.setProperty("/isExisting", false);
            vm.setProperty("/TransactionLocked", false);
            vm.setProperty("/PostingDate", postingDate);
            vm.setProperty("/Hospital", "");
            vm.setProperty("/Modality", "");
            vm.setProperty("/Modalities", []);
            vm.setProperty("/CostCenter", "");
            vm.setProperty("/ProfitCenter", "");
            vm.setProperty("/Plant", "");
            vm.setProperty("/StorageLocation", "");
            vm.setProperty("/Items", []);
            vm.setProperty("/MaterialDialogResults", []);
            vm.setProperty("/MaterialDialogSelected", []);
            vm.setProperty("/MaterialDialogMessage", "");
            vm.setProperty("/MaterialDialogMessageType", "Information");
            vm.setProperty("/SelectedItemIDs", []);
            vm.setProperty("/ErrorMessage", "");
            vm.setProperty("/ClientRequestId", crypto.randomUUID());
            const search = this.byId("matSearch");
            if (search) search.setValue("");
        },

        onBackToTransactions: async function () {
            this.getOwnerComponent().getRouter().navTo("sharedNursing");
        },

        onTransactionRowPress: function (event) {
            const vm = this._vm();
            const row = vm.getProperty(event.getSource().getBindingContext("view").getPath());
            if (!row || !row.ID) return;
            this.getOwnerComponent().getRouter().navTo("sharedTransaction", { id: row.ID });
        },

        onDeleteTransaction: function (event) {
            const row = this._vm().getProperty(event.getSource().getBindingContext("view").getPath());
            if (!row || !row.ID || !row.CanDelete) return;
            const deleteAction = this.getText("sharedDeleteAction");
            MessageBox.warning(this.getText("sharedDeleteConfirm", [row.TransactionNo]), {
                title: this.getText("sharedDeleteTitle"),
                actions: [deleteAction, MessageBox.Action.CANCEL],
                emphasizedAction: deleteAction,
                onClose: action => {
                    if (action === deleteAction) this._deleteTransaction(row);
                }
            });
        },

        _deleteTransaction: async function (row) {
            if (this._deletingTransactionId) return;
            this._deletingTransactionId = row.ID;
            try {
                const result = await this.callAction("deleteSharedTransaction", { ID: row.ID });
                MessageToast.show(this.getText("sharedDeleteSuccess", [result.TransactionNo || row.TransactionNo]));
                await this._loadTransactions();
            } catch (error) {
                this.showError(error);
            } finally {
                this._deletingTransactionId = null;
            }
        },

        _setDetail: function (detail) {
            const vm = this._vm();
            const items = (detail.Items || []).map(item => ({
                ID: item.ID,
                Material: item.Material || "",
                Description: item.Description || "",
                ProductType: item.ProductType || "",
                IsBatchManagementRequired: item.IsBatchManagementRequired === true
                    || item.IsBatchManagementRequired === "true"
                    || item.IsBatchManagementRequired === "X"
                    || item.IsBatchManagementRequired === "x"
                    || item.IsBatchManagementRequired === 1
                    || item.IsBatchManagementRequired === "1",
                Quantity: item.Quantity == null ? "" : String(item.Quantity),
                BUOM: item.BUOM || "",
                PlantSloc: [detail.Plant, detail.StorageLocation].filter(Boolean).join(" / "),
                CostCenter: detail.CostCenter || "",
                Available: item.Status === "Posted" ? (item.AvailableAfter ?? SNAPSHOT_UNAVAILABLE) : null,
                // A line with no entered quantity is still a draft, even if an
                // older save marked it Error because stock was unavailable.
                StatusCode: item.Status === "Error" && (item.Quantity == null || item.Quantity === "")
                    ? "Draft" : (item.Status || "Draft"),
                StatusMessage: item.Message || "",
                SAPMaterialDocument: item.SAPMaterialDocument || "",
                SAPMaterialDocumentYear: item.SAPMaterialDocumentYear || "",
                SAPMaterialDocumentItem: item.SAPMaterialDocumentItem || "",
                BatchDetails: item.BatchDetails || "",
                QtyState: "None", QtyStateText: ""
            }));
            const allFinal = items.length > 0 && items.every(item => ["Posted", "Blocked"].includes(item.StatusCode));
            const locked = ["Blocked", "Posting", "Posted"].includes(detail.Status) || allFinal
                || items.some(item => ["Blocked", "Posting"].includes(item.StatusCode));
            vm.setProperty("/mode", "Detail");
            vm.setProperty("/ID", detail.ID || "");
            vm.setProperty("/TransactionNo", detail.TransactionNo || "");
            vm.setProperty("/TransactionStatus", detail.Status || "Draft");
            vm.setProperty("/isExisting", true);
            vm.setProperty("/TransactionLocked", locked);
            vm.setProperty("/PostingDate", String(detail.PostingDate || "").slice(0, 10));
            vm.setProperty("/Hospital", detail.Hospital || "");
            vm.setProperty("/Modality", detail.Modality || "");
            this._setHospitalModalities(detail.Hospital || "");
            vm.setProperty("/CostCenter", detail.CostCenter || "");
            vm.setProperty("/ProfitCenter", detail.ProfitCenter || "");
            vm.setProperty("/Plant", detail.Plant || "");
            vm.setProperty("/StorageLocation", detail.StorageLocation || "");
            vm.setProperty("/Items", items);
            vm.setProperty("/SelectedItemIDs", []);
            vm.setProperty("/MaterialDialogResults", []);
            vm.setProperty("/MaterialDialogSelected", []);
            vm.setProperty("/MaterialDialogMessage", "");
            vm.setProperty("/MaterialDialogMessageType", "Information");
            vm.setProperty("/ErrorMessage", detail.Message || "");
            const search = this.byId("matSearch");
            if (search) search.setValue("");
        },

        _setHospitalModalities: function (hospital) {
            const assignments = this._vm().getProperty("/Assignments") || [];
            const codes = [...new Set(assignments.filter(row => row.Hospital === String(hospital))
                .map(row => row.Modality).filter(Boolean))].sort();
            this._vm().setProperty("/Modalities", codes.map(code => ({ key: code, text: code })));
        },

        onHospitalChange: function () {
            const vm = this._vm();
            if (vm.getProperty("/isExisting")) return;
            const hospital = vm.getProperty("/Hospital");
            this._assignmentRequest += 1;
            this._setHospitalModalities(hospital);
            vm.setProperty("/Modality", "");
            this._clearNewAssignment();
        },

        onModalityChange: async function () {
            const vm = this._vm();
            if (vm.getProperty("/isExisting")) return;
            const hospital = vm.getProperty("/Hospital"), modality = vm.getProperty("/Modality");
            const request = ++this._assignmentRequest;
            this._clearNewAssignment();
            if (!hospital || !modality) return;
            try {
                const assignment = await this.callFunction("deriveSharedAssignment", { hospital, modality });
                if (request !== this._assignmentRequest) return;
                if (assignment.Message) {
                    vm.setProperty("/ErrorMessage", assignment.Message);
                    return;
                }
                vm.setProperty("/CostCenter", assignment.CostCenter || "");
                vm.setProperty("/ProfitCenter", assignment.ProfitCenter || "");
                vm.setProperty("/Plant", assignment.Plant || "");
                vm.setProperty("/StorageLocation", assignment.StorageLocation || "");
                vm.setProperty("/Items", (vm.getProperty("/Items") || []).map(item => ({
                    ...item,
                    PlantSloc: [assignment.Plant, assignment.StorageLocation].filter(Boolean).join(" / "),
                    CostCenter: assignment.CostCenter || ""
                })));
                vm.setProperty("/ErrorMessage", "");
            } catch (error) { this.showError(error); }
        },

        _clearNewAssignment: function () {
            const vm = this._vm();
            vm.setProperty("/Items", []);
            vm.setProperty("/MaterialDialogResults", []);
            vm.setProperty("/MaterialDialogSelected", []);
            vm.setProperty("/MaterialDialogMessage", "");
            vm.setProperty("/MaterialDialogMessageType", "Information");
            vm.setProperty("/CostCenter", "");
            vm.setProperty("/ProfitCenter", "");
            vm.setProperty("/Plant", "");
            vm.setProperty("/StorageLocation", "");
            vm.setProperty("/SelectedItemIDs", []);
            vm.setProperty("/ClientRequestId", crypto.randomUUID());
            vm.setProperty("/ErrorMessage", "");
            const search = this.byId("matSearch");
            if (search) search.setValue("");
        },

        onPostingDateChange: function () { this._vm().setProperty("/ErrorMessage", ""); },

        onOpenMaterialValueHelp: async function () {
            const vm = this._vm();
            if (!vm.getProperty("/Hospital") || !vm.getProperty("/Modality")) {
                return MessageToast.show(this.getText("sharedSelectAssignmentFirst"));
            }
            if (vm.getProperty("/TransactionLocked")) return;

            try {
                if (!this._materialValueHelpDialog) {
                    if (!this._materialValueHelpDialogPromise) {
                        this._materialValueHelpDialogPromise = Fragment.load({
                            id: this.getView().getId(),
                            name: "aaml.material.view.fragments.SharedMaterialValueHelp",
                            controller: this
                        }).then(dialog => {
                            this.getView().addDependent(dialog);
                            return dialog;
                        });
                    }
                    try {
                        this._materialValueHelpDialog = await this._materialValueHelpDialogPromise;
                    } catch (error) {
                        this._materialValueHelpDialogPromise = null;
                        throw error;
                    }
                }
                const search = this.byId("materialValueHelpSearch");
                const table = this.byId("materialValueHelpTable");
                if (search) search.setValue("");
                if (table) table.removeSelections(true);
                vm.setProperty("/MaterialDialogSelected", []);
                vm.setProperty("/MaterialDialogMessage", "");
                vm.setProperty("/MaterialDialogMessageType", "Information");
                this._materialValueHelpDialog.open();
                await this._loadMaterialValueHelpRows("");
            } catch (error) {
                this.showError(error);
            }
        },

        onMaterialValueHelpSearch: function (event) {
            const query = event && event.getParameter("query");
            const search = this.byId("materialValueHelpSearch");
            return this._loadMaterialValueHelpRows(query == null ? search.getValue() : query);
        },

        _loadMaterialValueHelpRows: async function (term) {
            const vm = this._vm();
            const hospital = vm.getProperty("/Hospital"), modality = vm.getProperty("/Modality");
            const query = String(term || "").trim();
            const request = this._materialDialogRequest = (this._materialDialogRequest || 0) + 1;
            const resultsTable = this.byId("materialValueHelpTable");
            if (resultsTable) resultsTable.removeSelections(true);
            vm.setProperty("/MaterialDialogSelected", []);
            if (!hospital || !modality) {
                vm.setProperty("/MaterialDialogResults", []);
                vm.setProperty("/MaterialDialogMessage", this.getText("sharedRequiredHeader"));
                vm.setProperty("/MaterialDialogMessageType", "Information");
                vm.setProperty("/MaterialDialogBusy", false);
                return;
            }
            if (query && query.length < 2) {
                vm.setProperty("/MaterialDialogResults", []);
                vm.setProperty("/MaterialDialogMessage", this.getText("materialValueHelpMinChars"));
                vm.setProperty("/MaterialDialogMessageType", "Information");
                vm.setProperty("/MaterialDialogBusy", false);
                return;
            }

            vm.setProperty("/MaterialDialogBusy", true);
            vm.setProperty("/MaterialDialogMessage", "");
            vm.setProperty("/MaterialDialogMessageType", "Information");
            try {
                const result = await this.callFunction("searchNursingMaterials", { term: query, hospital, modality });
                if (request !== this._materialDialogRequest
                    || hospital !== vm.getProperty("/Hospital") || modality !== vm.getProperty("/Modality")) return;
                vm.setProperty("/MaterialDialogResults", this._rows(result));
            } catch (error) {
                if (request === this._materialDialogRequest) {
                    vm.setProperty("/MaterialDialogResults", []);
                    vm.setProperty("/MaterialDialogMessage", error.message || String(error));
                    vm.setProperty("/MaterialDialogMessageType", "Error");
                }
            } finally {
                if (request === this._materialDialogRequest) vm.setProperty("/MaterialDialogBusy", false);
            }
        },

        onMaterialValueHelpSelectionChange: function () {
            const table = this.byId("materialValueHelpTable");
            const selected = table ? table.getSelectedItems()
                .map(item => item.getBindingContext("view").getObject()) : [];
            this._vm().setProperty("/MaterialDialogSelected", selected);
        },

        onMaterialValueHelpConfirm: function () {
            const vm = this._vm();
            const materials = vm.getProperty("/MaterialDialogSelected") || [];
            if (!materials.length) return MessageToast.show(this.getText("materialValueHelpSelectFirst"));
            materials.forEach(material => this._add(material));
            vm.setProperty("/MaterialDialogSelected", []);
            if (this._materialValueHelpDialog) this._materialValueHelpDialog.close();
        },

        onMaterialValueHelpCancel: function () {
            if (this._materialValueHelpDialog) this._materialValueHelpDialog.close();
            this._vm().setProperty("/MaterialDialogSelected", []);
        },

        onExit: function () {
            this._materialDialogRequest = (this._materialDialogRequest || 0) + 1;
            if (this._materialValueHelpDialog) {
                this._materialValueHelpDialog.destroy();
                this._materialValueHelpDialog = null;
            }
            this._materialValueHelpDialogPromise = null;
        },

        _add: function (material) {
            const vm = this._vm(), items = vm.getProperty("/Items") || [];
            if (vm.getProperty("/TransactionLocked")) return;
            if (items.some(item => item.Material === material.Material && !isLockedStatus(item.StatusCode))) {
                MessageToast.show(this.getText("sharedDuplicateMaterial"));
            } else {
                const item = {
                    ID: crypto.randomUUID(), Material: material.Material, Description: material.Description || "",
                    ProductType: material.ProductType || "", Quantity: "", BUOM: material.BUOM || "",
                    IsBatchManagementRequired: material.IsBatchManagementRequired === true
                        || material.IsBatchManagementRequired === "true"
                        || material.IsBatchManagementRequired === "X"
                        || material.IsBatchManagementRequired === "x"
                        || material.IsBatchManagementRequired === 1
                        || material.IsBatchManagementRequired === "1",
                    PlantSloc: [vm.getProperty("/Plant"), vm.getProperty("/StorageLocation")].filter(Boolean).join(" / "),
                    CostCenter: vm.getProperty("/CostCenter") || "",
                    Available: material.Available ?? null, StatusCode: "Draft",
                    StatusMessage: material.Available != null && !(Number(material.Available) > 0) ? this.getText("noStock") : "",
                    QtyState: "None", QtyStateText: "",
                    SAPMaterialDocument: "", SAPMaterialDocumentYear: "", SAPMaterialDocumentItem: "", BatchDetails: ""
                };
                vm.setProperty("/Items", [...items, item]);
            }
            vm.setProperty("/MaterialDialogSelected", []);
            const field = this.byId("matSearch");
            if (field) { field.setValue(""); if (!sap.ui.Device.system.phone) field.focus(); }
        },

        _qtyError: function (item, quantity) {
            const entered = String(quantity == null ? "" : quantity).trim();
            if (!entered) return null;
            const qty = Number(entered);
            if (!Number.isFinite(qty) || !(qty > 0)) return this.getText("qtyMustBePositive");
            if (item.Available === null || item.Available === undefined || item.Available === SNAPSHOT_UNAVAILABLE) return null;
            const available = Number(item.Available);
            if (!(available > 0)) return this.getText("noStock");
            return qty > available ? this.getText("qtyExceedsStock", [available]) : null;
        },

        onQtyChange: function (event) {
            const vm = this._vm(), path = event.getSource().getBindingContext("view").getPath();
            const item = vm.getProperty(path);
            if (!item || isLockedStatus(item.StatusCode) || vm.getProperty("/TransactionLocked")) return;
            const quantity = String(event.getParameter("value") == null ? "" : event.getParameter("value")).trim();
            const error = this._qtyError(item, quantity);
            vm.setProperty(path + "/Quantity", quantity);
            vm.setProperty(path + "/QtyState", error ? "Error" : "None");
            vm.setProperty(path + "/QtyStateText", error || "");
            vm.setProperty(path + "/StatusCode", quantity ? (error ? "Error" : "Ready") : "Draft");
            if (quantity && !error) vm.setProperty(path + "/StatusMessage", "");
            else if (error) vm.setProperty(path + "/StatusMessage", error);
        },

        onRemove: function (event) {
            const vm = this._vm(), item = vm.getProperty(event.getSource().getBindingContext("view").getPath());
            if (!item || isLockedStatus(item.StatusCode) || vm.getProperty("/TransactionLocked")) return;
            vm.setProperty("/Items", (vm.getProperty("/Items") || []).filter(row => row.ID !== item.ID));
        },

        onSelectionChange: function (event) {
            const selected = event.getSource().getSelectedContexts().map(context => context.getObject())
                .filter(item => item && item.ID && !isLockedStatus(item.StatusCode)).map(item => item.ID);
            this._vm().setProperty("/SelectedItemIDs", [...new Set(selected)]);
        },

        _savePayload: function () {
            const data = this._vm().getData();
            const input = {
                ClientRequestId: data.ClientRequestId,
                PostingDate: data.PostingDate,
                Hospital: data.Hospital,
                Modality: data.Modality,
                Items: (data.Items || []).map(item => ({
                    ID: item.ID,
                    Material: item.Material,
                    Description: item.Description,
                    ProductType: item.ProductType,
                    IsBatchManagementRequired: item.IsBatchManagementRequired === true
                        || item.IsBatchManagementRequired === "true"
                        || item.IsBatchManagementRequired === "X"
                        || item.IsBatchManagementRequired === "x"
                        || item.IsBatchManagementRequired === 1
                        || item.IsBatchManagementRequired === "1",
                    Quantity: item.Quantity === "" || item.Quantity == null ? null : Number(item.Quantity),
                    BUOM: item.BUOM,
                    Status: item.StatusCode,
                    Message: item.StatusMessage
                }))
            };
            if (data.ID) input.ID = data.ID;
            return input;
        },

        _persistDetail: async function () {
            const vm = this._vm(), data = vm.getData();
            if (!data.PostingDate || !data.Hospital || !data.Modality) throw new Error(this.getText("sharedRequiredHeader"));
            if (!data.Plant || !data.StorageLocation) throw new Error(this.getText("sharedAssignmentRequired"));
            const detail = await this.callAction("saveSharedTransaction", { input: this._savePayload() });
            this._setDetail(detail);
            return detail;
        },

        onSaveTransaction: async function () {
            const vm = this._vm();
            if (vm.getProperty("/TransactionLocked")) return;
            vm.setProperty("/busy", true);
            try {
                const detail = await this._persistDetail();
                MessageToast.show(this.getText("sharedTransactionSaved", [detail.TransactionNo]));
                this.getOwnerComponent().getRouter().navTo("sharedNursing");
            } catch (error) { this.showError(error); }
            finally { vm.setProperty("/busy", false); }
        },

        _refreshAvailable: async function () {
            const vm = this._vm(), hospital = vm.getProperty("/Hospital"), modality = vm.getProperty("/Modality");
            if (!hospital || !modality) return;
            const items = vm.getProperty("/Items") || [];
            const byMaterial = new Map();
            for (const item of items) {
                if (byMaterial.has(item.Material)) continue;
                try {
                    const rows = this._rows(await this.callFunction("searchNursingMaterials", { term: item.Material, hospital, modality }));
                    const match = rows.find(row => String(row.Material) === String(item.Material));
                    byMaterial.set(item.Material, match ? {
                        Available: match.Available ?? null, ProductType: match.ProductType || "",
                        Description: match.Description || "", BUOM: match.BUOM || "",
                        IsBatchManagementRequired: match.IsBatchManagementRequired === true
                            || match.IsBatchManagementRequired === "true"
                            || match.IsBatchManagementRequired === "X"
                            || match.IsBatchManagementRequired === "x"
                            || match.IsBatchManagementRequired === 1
                            || match.IsBatchManagementRequired === "1"
                    } : { Available: null });
                } catch (error) {
                    console.warn("Could not refresh S/4 stock for Shared Nursing material", item.Material, error);
                    byMaterial.set(item.Material, { Available: null });
                }
            }
            if (hospital !== vm.getProperty("/Hospital") || modality !== vm.getProperty("/Modality")) return;
            vm.setProperty("/Items", items.map(item => {
                const current = byMaterial.get(item.Material);
                return current
                    ? {
                        ...item, ...(isLockedStatus(item.StatusCode) ? {} : { Available: current.Available }), ProductType: item.ProductType || current.ProductType || "",
                        Description: item.Description || current.Description || "", BUOM: item.BUOM || current.BUOM || "",
                        IsBatchManagementRequired: item.IsBatchManagementRequired || current.IsBatchManagementRequired || false
                    }
                    : item;
            }));
        },

        onRefreshStock: function () { this._refreshAvailable(); },

        onPostSelected: async function () {
            const vm = this._vm(), table = this.byId("sharedItemsTable");
            const selectedIDs = [...new Set((table ? table.getSelectedContexts() : [])
                .map(context => context.getObject()).filter(item => item && item.ID && !isLockedStatus(item.StatusCode)).map(item => item.ID))];
            if (!selectedIDs.length) return MessageToast.show(this.getText("sharedSelectLines"));
            const data = vm.getData(), selectedRows = data.Items.filter(item => selectedIDs.includes(item.ID));
            const invalid = selectedRows.find(item => !(Number(item.Quantity) > 0) || this._qtyError(item, item.Quantity));
            if (invalid) return MessageBox.error(invalid.StatusMessage || this._qtyError(invalid, invalid.Quantity) || this.getText("enterQtyFirst"));
            if (vm.getProperty("/TransactionLocked")) return;
            vm.setProperty("/busy", true);
            try {
                const saved = await this._persistDetail();
                const persistedIDs = new Set((saved.Items || []).map(item => item.ID));
                const idsToPost = selectedIDs.filter(id => persistedIDs.has(id));
                if (!idsToPost.length) throw new Error(this.getText("sharedSelectLines"));
                const result = await this.callAction("postSharedTransaction", {
                    input: { TransactionID: saved.ID, ItemIDs: JSON.stringify(idsToPost) }
                });
                const refreshed = await this.callFunction("readSharedTransaction", { ID: saved.ID });
                this._setDetail(refreshed);
                table.removeSelections(true);
                const docs = [...new Set((result.Items || []).map(item => [item.SAPMaterialDocument, item.SAPMaterialDocumentYear]
                    .filter(Boolean).join("/")).filter(Boolean))];
                const sapMessage = result.Message || (docs.length ? docs.join(", ") : result.Status);
                const postedSelected = result.Items?.length === idsToPost.length
                    && result.Items.every(item => item.Status === "Posted");
                if (postedSelected) {
                    MessageBox.success([sapMessage, docs.length ? `${this.getText("filterSapDoc")}: ${docs.join(", ")}` : ""].filter(Boolean).join("\n"));
                } else MessageBox.warning(sapMessage || result.Status);
                await this._loadTransactions();
            } catch (error) { this.showError(error); }
            finally { vm.setProperty("/busy", false); }
        }
    });
});
