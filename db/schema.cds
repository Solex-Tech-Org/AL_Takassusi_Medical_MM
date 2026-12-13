namespace aaml.mc;

using {cuid, managed} from '@sap/cds/common';

type MaterialClass   : String(20) enum {
    Normal;
    NuclearLiquid;
    NuclearPowder;
    NursingShared;
};

type NuclearModel    : String(20) enum {
    LiquidDaily;
    PowderLongLife;
};

type RowStatus       : String(20) enum {
    Received;
    Ready;
    Blocked;
    PostingBlocked;
    Error;
    NeedsCorrection;
    Posted;
    Excluded;
    Reversed;
};

type PostingScenario : String(20) enum {
    Normal;
    NuclearConsumption;
    NuclearWaste;
    NursingShared;
};

type PostingCategory : String(20) enum {
    NMConsumption;
    NMWaste;
};

type Qty             : Decimal(15, 3);

// ---------------------------------------------------------------
// Case consumption row (one RIS source row = one waiting row)
// managed => createdAt/createdBy/modifiedAt/modifiedBy
// ---------------------------------------------------------------
@assert.unique: {
    SourceRecord: [SourceRecordId],
    Idempotency : [IdempotencyKey]
}
entity ConsumptionRequests : cuid, managed {
    // --- RIS source facts (user-facing) ---
    CaseId                   : String(40) @mandatory;
    SourceRecordId           : String(80) @mandatory;
    ProcedureCode            : String(40);
    Equipment                : String(40);
    ScanType                 : String(40);
    RISMaterialCode          : String(40);
    ServiceDateTime          : Timestamp;
    ServiceDate              : Date;
    Hospital                 : Association to Hospitals;
    Modality                 : Association to Modalities;
    Quantity                 : Qty;
    EntryUnit                : String(10);
    ActualMci                : Qty;
    PostingQuantity          : Qty;
    PostingUnit              : String(10);
    // --- determined / calculated (user-facing, read-only) ---
    Material                 : String(40);
    MaterialDescription      : String(120);
    MaterialClass            : MaterialClass;
    NuclearModel             : NuclearModel;
    MaximumMciPerVial        : Qty;
    CalculatedVials          : Qty;
    Batch                    : String(60);
    BatchDetails             : String(1000);
    BatchSource              : String(20); // LIQUID_EXACT_DATE | FEFO
    EstimatedWaste           : Qty; // Powder estimate; Liquid = "At close"
    Plant                    : String(10);
    StorageLocation          : String(10);
    CostCenter               : String(20);
    Status                   : RowStatus default 'Received';
    ErrorMessage             : String(500);
    // --- posting result (user-facing) ---
    SAPMaterialDocument      : String(10);
    SAPMaterialDocumentYear  : String(4);
    SAPMaterialDocumentItem  : String(6);
    SAPPostingDate            : Date;
    // --- technical (not exposed to normal UI) ---
    PostingScenario          : PostingScenario;
    PostingCategory          : PostingCategory;
    CorrelationId            : String(80);
    ExternalDocumentId       : String(80);
    IdempotencyKey           : String(80);
    DailyCloseId             : UUID;
    DailyGroupKey            : String(40);
    PrimaryDocumentReference : String(40);
    AllocationShare          : Decimal(9, 6);
    Action                   : String(10) default 'Create';
    Version                  : Integer default 1; // RIS version (ordering)
    SourceTimestamp          : Timestamp;
    PostingVersion           : Integer default 1; // bumped after reversal -> new idempotency key
    SAPProductType           : String(10); // raw A_Product.ProductType from S/4
    BatchExpiryDetails       : String(1000); // S/4 SLED per selected batch
    BatchAllocations         : Composition of many BatchAllocations
                                   on BatchAllocations.Request = $self;
    PostingHistory           : Composition of many CasePostingHistory
                                   on PostingHistory.Request = $self;
    PostingLogs              : Composition of many PostingLogs
                                   on PostingLogs.Request = $self;
    ValidationEvents         : Composition of many ValidationEvents
                                   on ValidationEvents.Request = $self;
}

// Source batches used by a primary posting (Liquid: 1 row; Powder FEFO: 1..n)
entity BatchAllocations : cuid {
    Request                 : Association to ConsumptionRequests;
    Sequence                : Integer;
    IsCurrent               : Boolean default true;
    Batch                   : String(40);
    ShelfLifeExpirationDate : Date;
    Quantity                : Qty;
    Unit                    : String(10);
    Vials                   : Qty;
    Mci                     : Qty;
    SAPMaterialDocument     : String(10);
    SAPMaterialDocumentYear : String(4);
    SAPMaterialDocumentItem : String(6);
}

entity ValidationEvents : cuid, managed {
    Request : Association to ConsumptionRequests;
    Source  : String(10); // RIS | USER | SYSTEM
    Code    : String(40);
    Message : String(500);
}

// One log row per attempt towards the Z Material API (also SAP-result report)
entity PostingLogs : cuid, managed {
    Request                 : Association to ConsumptionRequests;
    DailyClose              : Association to DailyCloses;
    Shared                  : Association to SharedConsumptions;
    Scenario                : PostingScenario;
    PostingVersion          : Integer;
    IdempotencyKey          : String(80);
    Outcome                 : String(20); // Success | BusinessError | TechnicalError
    Message                 : String(500);
    SAPMaterialDocument     : String(10);
    SAPMaterialDocumentYear : String(4);
    SAPMaterialDocumentItem : String(6);
}

// ---------------------------------------------------------------
// Consumption session = "معاملة سابقة": كل مرة اليوزر يعمل Create ويحدد From/To
// (الأرقام: إجمالي / اتعمله Post / المتبقي بتتحسب وقت القراءة من ConsumptionRequests)
// ---------------------------------------------------------------
@assert.unique: {Period: [
    DateFrom,
    DateTo
]}
entity ConsumptionSessions : cuid, managed {
    SessionNo : String(20); // CS-0001 ...
    DateFrom  : Date;
    DateTo    : Date;
}

// ---------------- Nuclear daily close / automatic NM waste ----------------
entity DailyCloses : cuid, managed {
    ServiceDate             : Date;
    DailyGroupKey           : String(40);
    Version                 : Integer default 1;
    Status                  : String(20); // WastePending | Posted | NoWaste | Error | Reversed
    WasteVials              : Qty;
    ErrorMessage            : String(500);
    IdempotencyKey          : String(80);
    SAPMaterialDocument     : String(10);
    SAPMaterialDocumentYear : String(4);
    SAPPostingDate           : Date;
    Allocations             : Composition of many WasteAllocations
                                  on Allocations.DailyClose = $self;
}

entity WasteAllocations : cuid {
    DailyClose               : Association to DailyCloses;
    Request                  : Association to ConsumptionRequests;
    CaseId                   : String(40);
    Hospital                 : Association to Hospitals;
    Modality                 : Association to Modalities;
    Material                 : String(40);
    Plant                    : String(10);
    StorageLocation          : String(10);
    Batch                    : String(40);
    NuclearModel             : NuclearModel;
    ReceivedOrOpenedVials    : Qty; // Liquid: received vials; Powder: opened vials (per source batch)
    ActualVials              : Qty; // total actual vials of the source batch (day)
    WasteVials               : Qty;
    WasteMci                 : Qty;
    AllocationShare          : Decimal(9, 6);
    PrimaryDocumentReference : String(40);
    Status                   : String(20); // Pending | Posted | Error | Reversed
    SAPMaterialDocument      : String(10);
    SAPMaterialDocumentYear  : String(4);
    SAPMaterialDocumentItem  : String(6);
}

entity Reversals : cuid, managed {
    Scope                : String(10); // Primary | Waste
    Request              : Association to ConsumptionRequests;
    DailyClose           : Association to DailyCloses;
    OriginalDocument     : String(10);
    OriginalDocumentYear : String(4);
    ReversalDocument     : String(10);
    ReversalDocumentYear : String(4);
    Reason               : String(255);
    ReplacementPosting   : String(40);
}

// Tracks each header-level cancellation independently so retries skip documents
// that SAP has already reversed and ambiguous transport outcomes are not replayed.
@assert.unique: {DocumentKey: [OriginalDocumentYear, OriginalDocument]}
entity DocumentCancellations : cuid, managed {
    Session                 : Association to ConsumptionSessions;
    Scope                   : String(10); // Primary | Waste
    OriginalDocument        : String(10);
    OriginalDocumentYear    : String(4);
    OriginalPostingDate     : Date;
    ReversalDocument        : String(10);
    ReversalDocumentYear    : String(4);
    ReversalPostingDate     : Date;
    Status                  : String(20); // Processing | Cancelled | Failed | Uncertain | Blocked
    AttemptCount            : Integer default 0;
    Reason                  : String(255);
    Message                 : String(500);
}

// Keep every successful primary posting version after its live SAP reference is cleared.
@assert.unique: {RequestVersion: [Request, PostingVersion]}
entity CasePostingHistory : cuid, managed {
    Request                 : Association to ConsumptionRequests;
    PostingVersion          : Integer;
    Scenario                : PostingScenario;
    OriginalDocument        : String(10);
    OriginalDocumentYear    : String(4);
    OriginalDocumentItem    : String(6);
    OriginalDocumentItems   : String(1000);
    OriginalPostingDate     : Date;
    Status                  : String(20); // Posted | Reversed
    ReversalDocument        : String(10);
    ReversalDocumentYear    : String(4);
    ReversalPostingDate     : Date;
}

// Individual case-item reversals. A single SAP material document can contain
// cases that remain posted, so item cancellations need their own audit rows.
@assert.unique: {RequestPostingItem: [Request, PostingVersion, OriginalDocumentYear, OriginalDocument, OriginalDocumentItem]}
entity CaseItemCancellations : cuid, managed {
    Request                 : Association to ConsumptionRequests;
    PostingVersion          : Integer;
    OriginalDocument        : String(10);
    OriginalDocumentYear    : String(4);
    OriginalDocumentItem    : String(6);
    OriginalPostingDate     : Date;
    ReversalDocument        : String(10);
    ReversalDocumentYear    : String(4);
    ReversalDocumentItem    : String(6);
    ReversalPostingDate     : Date;
    Status                  : String(20); // Processing | Cancelled | Failed | Uncertain
    AttemptCount            : Integer default 0;
    Reason                  : String(255);
    Message                 : String(500);
}

// ---------------- Shared Nursing ----------------
@assert.unique: {
    Idempotency      : [IdempotencyKey],
    TransactionNumber: [TransactionNo]
}
entity SharedConsumptions : cuid, managed {
    TransactionNo           : String(20);
    PostingDate             : Date;
    Hospital                : Association to Hospitals;
    Modality                : Association to Modalities;
    Plant                   : String(10);
    StorageLocation         : String(10);
    CostCenter              : String(20);
    ProfitCenter            : String(20);
    Status                  : String(20); // Draft | Posting | PartiallyPosted | Posted | Error | Blocked
    IdempotencyKey          : String(80);
    CorrelationId           : String(80);
    ExternalDocumentId      : String(80);
    SAPMaterialDocument     : String(10);
    SAPMaterialDocumentYear : String(4);
    ErrorMessage            : String(500);
    Items                   : Composition of many SharedConsumptionItems
                                  on Items.Parent = $self;
}

entity SharedConsumptionItems : cuid {
    Parent                  : Association to SharedConsumptions;
    Line                    : Integer;
    Material                : String(40);
    ProductType             : String(20);
    MaterialDescription     : String(120);
    IsBatchManagementRequired : Boolean default false;
    Quantity                : Qty;
    BUOM                    : String(10);
    Status                  : String(20); // Draft | Posting | Posted | Error | Blocked
    SAPMaterialDocument     : String(10);
    SAPMaterialDocumentYear : String(4);
    SAPMaterialDocumentItem : String(6);
    PostingVersion          : Integer default 1;
    BatchAllocationsJson    : LargeString;
    AvailableAfter          : Decimal(15, 3);
    Message                 : String(255);
}

// Item-level Shared Nursing reversals. Keep the history separate from the
// mutable transaction line so a cancelled line can be safely reposted.
@assert.unique: {SharedItemPostingItem: [SharedItem, PostingVersion, OriginalDocumentYear, OriginalDocument, OriginalDocumentItem]}
entity SharedItemCancellations : cuid, managed {
    SharedItem              : Association to SharedConsumptionItems;
    Shared                  : Association to SharedConsumptions;
    TransactionNo           : String(20);
    Hospital                : String(40);
    Modality                : String(40);
    PostingVersion          : Integer;
    Material                : String(40);
    OriginalDocument        : String(10);
    OriginalDocumentYear    : String(4);
    OriginalDocumentItem    : String(6);
    OriginalPostingDate     : Date;
    ReversalDocument        : String(10);
    ReversalDocumentYear    : String(4);
    ReversalDocumentItem    : String(6);
    ReversalPostingDate     : Date;
    Status                  : String(20); // Processing | Cancelled | Failed | Uncertain
    AttemptCount            : Integer default 0;
    Reason                  : String(255);
    Message                 : String(500);
}

// ---------------- Configuration / master-data mirrors ----------------
// In production these values come from SAP material master / MM-FI configuration
// via the integration layer. Local tables = replaceable staging/config.
entity MaterialMaster {
    key Material                      : String(40);
        ProductOldID                  : String(40);
        Description                   : String(120);
        MaterialType                  : String(20); // Normal | Nuclear | Nursing
        NuclearModel                  : NuclearModel; // mandatory when MaterialType = Nuclear
        ProductType                   : String(10);
        IsBatchManagementRequired     : Boolean default false;
        TotalShelfLife                : Decimal(10, 3);
        ShelfLifeExpirationDatePeriod : String(3);
        BaseUnit                      : String(10);
        MaxMciPerVial                 : Qty;
        Active                        : Boolean default true;
}

entity ProcedureMaterialMap {
    key ProcedureCode : String(40);
        Material      : String(40);
}

entity HospitalModalityMap : cuid {
    Hospital        : Association to Hospitals;
    Modality        : Association to Modalities;
    Plant           : String(10);
    StorageLocation : String(10);
    CostCenter      : String(20);
    CopaAssignment  : String(60); // PLACEHOLDER: real CO-PA characteristics not in FSD
    Active          : Boolean default true;
}

// Retain the legacy table in existing PostgreSQL deployments. The live schema
// still contains it, so schema evolution must not try to drop it automatically.
@cds.persistence.exists
entity ModalityProcessCenterMappings {
    key Modality      : String(20);
    key ProcessCenter : String(20);
}

// Code lists used by inbound data and application value helps.
entity Hospitals {
    key Code        : String(20);
        Description : String(120);
}

entity Modalities {
    key Code        : String(20);
        Description : String(120);
        SortOrder   : Integer;
}

// A mapping is a modality/process-center pair; composite keys allow multiple centers per modality.
entity ModalityProfitCenterMappings {
    key Modality     : String(20) @mandatory;
    key ProfitCenter : String(20) @mandatory;
}

entity MovementTypeConfig {
    key Scenario          : PostingScenario;
        GoodsMovementType : String(10); // tenant-approved goods-issue type (Z01 confirmed for Normal test)
        GoodsMovementCode : String(10); // goods issue code 03, confirmed by the custom API example
        Active            : Boolean default true;
}

// MOCK ONLY: stands in for S/4 batch/stock reads (see common/integration)
entity BatchStockSnapshot : cuid {
    Material                      : String(40);
    Plant                         : String(10);
    StorageLocation               : String(10);
    Batch                         : String(40);
    UnrestrictedQty               : Qty;
    ReceivedQty                   : Qty;
    ShelfLifeExpirationDate       : Date;
    BatchAvailabilityDate         : Date;
    MatlBatchIsInRstrcdUseStock   : Boolean default false;
    BatchIsMarkedForDeletion      : Boolean default false;
    BatchPlantIsMarkedForDeletion : Boolean default false;
    InventoryStockType            : String(2) default '01';
    InventorySpecialStockType     : String(1);
}
