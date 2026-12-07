using {aaml.mc as db} from '../../db/schema';

extend service MaterialConsumptionService {

    @readonly
    entity SharedConsumptions as projection on db.SharedConsumptions;

    type NursingMaterial {
        Material    : String;
        Description : String;
        ProductType : String;
        BUOM        : String;
        Available   : Decimal(15, 3);
        IsBatchManagementRequired : Boolean;
    }

    type NursingAssignment {
        Hospital        : String;
        Modality        : String;
        Plant           : String;
        StorageLocation : String;
    }

    @readonly
    @cds.persistence.skip
    entity NursingAssignments {
        key ID              : String(100);
            Hospital        : String(20);
            Modality        : String(20);
            Plant           : String(10);
            StorageLocation : String(10);
    }

    type SharedAssignment {
        Plant           : String;
        StorageLocation : String;
        CostCenter      : String;
        ProfitCenter    : String;
        Message         : String;
    }

    type SharedItemInput {
        ID          : String(36);
        Material    : String;
        Description : String;
        ProductType : String(20);
        IsBatchManagementRequired : Boolean;
        Quantity    : Decimal(15, 3);
        BUOM        : String;
        Status      : String(20);
        Message     : String(255);
    }

    type SharedInput {
        PostingDate     : Date;
        Hospital        : String;
        Modality        : String;
        ClientRequestId : String;
        Items           : many SharedItemInput;
    }

    type SharedTransactionInput {
        ID              : String(36);
        ClientRequestId : String(80);
        PostingDate     : Date;
        Hospital        : String(20);
        Modality        : String(20);
        Items           : many SharedItemInput;
    }

    type SharedPostInput {
        TransactionID : String(36);
        ItemIDs       : String(5000);
    }

    type SharedTransactionItem {
        ID                      : String(36);
        Line                    : Integer;
        Material                : String(40);
        ProductType             : String(20);
        Description             : String(120);
        IsBatchManagementRequired : Boolean;
        Quantity                : Decimal(15, 3);
        BUOM                    : String(10);
        Status                  : String(20);
        Message                 : String(500);
        AvailableAfter          : Decimal(15, 3);
        SAPMaterialDocument     : String(10);
        SAPMaterialDocumentYear : String(4);
        SAPMaterialDocumentItem : String(6);
        PostingVersion          : Integer;
        PostingHistoryData      : LargeString;
        BatchDetails            : String(2000);
    }

    type SharedTransactionSummary {
        ID              : String(36);
        TransactionNo   : String(20);
        PostingDate     : Date;
        Hospital        : String(20);
        Modality        : String(20);
        Plant           : String(10);
        StorageLocation : String(10);
        CostCenter      : String(20);
        ProfitCenter    : String(20);
        GoodsMovementType : String(10);
        Status          : String(20);
        TotalItems      : Integer;
        PostedItems     : Integer;
        ItemStatusSummary : String(500);
        CancellableDocuments : Integer;
        CanCancel       : Boolean;
        SAPDocuments    : String(500);
        Message         : String(500);
        createdAt       : Timestamp;
        CanDelete       : Boolean;
    }

    type SharedTransactionDeleteResult {
        ID            : String(36);
        TransactionNo : String(20);
        DeletedItems  : Integer;
    }

    type SharedTransactionDetail {
        ID              : String(36);
        TransactionNo   : String(20);
        PostingDate     : Date;
        Hospital        : String(20);
        Modality        : String(20);
        Plant           : String(10);
        StorageLocation : String(10);
        CostCenter      : String(20);
        ProfitCenter    : String(20);
        Status          : String(20);
        Message         : String(500);
        Items           : many SharedTransactionItem;
    }

    type SharedItemResult {
        ID                      : String(36);
        Material                : String;
        Status                  : String;
        Message                 : String;
        SAPMaterialDocument     : String(10);
        SAPMaterialDocumentYear : String(4);
        SAPMaterialDocumentItem : String;
        AvailableAfter          : Decimal(15, 3);
        BatchDetails            : String(2000);
    }

    type SharedItemCancellationResult {
        ID                  : String(36);
        TransactionNo       : String(20);
        Line                : Integer;
        Material            : String(40);
        Status              : String(20);
        Message             : String(500);
        CancellationSucceeded : Boolean;
    }

    type SharedTransactionCancellationResult {
        ID                  : String(36);
        TransactionNo       : String(20);
        Status              : String(30);
        TotalDocuments      : Integer;
        CancelledDocuments  : Integer;
        FailedDocuments     : Integer;
        Message             : String(5000);
    }

    type SharedResult {
        Status                  : String;
        Message                 : String;
        SAPMaterialDocument     : String;
        SAPMaterialDocumentYear : String;
        Items                   : many SharedItemResult;
    }


    function listNursingAssignments()                             returns many NursingAssignment;

    function listSharedTransactions()                             returns many SharedTransactionSummary;

    function listSharedTransactionsForPeriod(fromDate: Date,
                                              toDate: Date)        returns many SharedTransactionSummary;

    function readSharedTransaction(ID: String(36))                returns SharedTransactionDetail;

    function searchNursingMaterials(term: String,
                                    hospital: String,
                                    modality: String)             returns many NursingMaterial;

    function deriveSharedAssignment(hospital: String,
                                    modality: String)             returns SharedAssignment;

    action   validateShared(input: SharedInput)                   returns SharedResult;

    action   postShared(input: SharedInput)                       returns SharedResult;

    action   saveSharedTransaction(input: SharedTransactionInput) returns SharedTransactionDetail;

    action   postSharedTransaction(input: SharedPostInput)        returns SharedResult;

    action   cancelSharedItems(ids: many UUID, reason: String(255)) returns many SharedItemCancellationResult;

    action   cancelSharedTransaction(ID: String(36), reason: String(255)) returns SharedTransactionCancellationResult;

    action   deleteSharedTransaction(ID: String(36))              returns SharedTransactionDeleteResult;

}
