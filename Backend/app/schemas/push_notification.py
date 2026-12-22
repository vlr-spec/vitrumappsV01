"""Pydantic schemas for Web Push subscriptions, alert recipients, and Hot & Cold defect alerts."""

from datetime import date
from typing import List, Optional, Union

from pydantic import AliasChoices, BaseModel, ConfigDict, Field


class VapidPublicKeyResponse(BaseModel):
    public_key: str
    configured: bool


class PushSubscriptionKeys(BaseModel):
    p256dh: str = Field(min_length=1, max_length=500)
    auth: str = Field(min_length=1, max_length=255)


class PushSubscribeRequest(BaseModel):
    endpoint: str = Field(min_length=1, max_length=1000)
    keys: PushSubscriptionKeys
    user_agent: Optional[str] = Field(default=None, max_length=500)


class PushSubscribeResponse(BaseModel):
    ok: bool = True
    subscription_id: int
    endpoint: str


class PushUnsubscribeRequest(BaseModel):
    endpoint: str = Field(min_length=1, max_length=1000)


class PushUnsubscribeResponse(BaseModel):
    ok: bool = True
    deleted: bool


class PushRecipientItem(BaseModel):
    employee_id: str
    employee_name: str
    department: str = ""
    role: str = "Viewer"
    has_subscription: bool
    subscription_count: int = 0


class AlertRecipientConfigItem(BaseModel):
    id: Optional[int] = None
    user_id: str = Field(min_length=1, max_length=100)
    machine_no: Optional[int] = Field(default=None, ge=1, le=4)
    active: bool = True


class AlertRecipientsSettingsResponse(BaseModel):
    items: List[AlertRecipientConfigItem]
    users: List[PushRecipientItem]


class AlertRecipientsUpdateRequest(BaseModel):
    items: List[AlertRecipientConfigItem]


class DefectAlertItemInput(BaseModel):
    section: int = Field(ge=1, le=20)
    cavity: str = Field(min_length=1, max_length=20)
    defect_type: str = Field(min_length=1, max_length=255)
    mould: Optional[str] = Field(default=None, max_length=100)
    remark: Optional[str] = Field(default=None, max_length=1000)


class DefectAlertCreateRequest(BaseModel):
    machine_no: int = Field(ge=1, le=4)
    date: date
    shift: Union[int, str]
    hour_slot: str = Field(min_length=1, max_length=20)
    defects: List[DefectAlertItemInput] = Field(min_length=1)
    recipient_user_ids: List[str] = Field(min_length=1)
    note: Optional[str] = Field(default=None, max_length=1000)


class DefectAlertRecipientResult(BaseModel):
    user_id: str
    employee_name: Optional[str] = None
    status: str
    error: Optional[str] = None
    subscription_count: int = 0


class DefectAlertCreateResponse(BaseModel):
    alert_id: int
    queued_count: int
    skipped_count: int
    failed_count: int
    results: List[DefectAlertRecipientResult]


class HourlyHotEndRowPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    section: int = Field(ge=1, le=20)
    cavity: str = Field(min_length=1, max_length=20)
    mould: Optional[str] = Field(default=None, max_length=100)
    mould_touched: Optional[bool] = Field(
        default=None,
        validation_alias=AliasChoices("mouldTouched", "mould_touched"),
    )
    weight: Optional[str] = Field(default=None, max_length=50)
    defects: List[str] = Field(default_factory=list)
    defect: Optional[str] = Field(default=None, max_length=255)
    remark: Optional[str] = Field(default=None, max_length=1000)

    def normalized_defects(self) -> List[str]:
        raw = list(self.defects or [])
        if self.defect and self.defect.strip():
            raw.append(self.defect)
        return list(dict.fromkeys(str(d).strip() for d in raw if str(d).strip()))


class HourlyHotEndSaveRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    machine_no: int = Field(
        ge=1,
        le=4,
        validation_alias=AliasChoices("machine_no", "machine"),
    )
    date: date
    shift: Union[int, str]
    product: Optional[str] = Field(default=None, max_length=255)
    hour_slot: str = Field(
        min_length=1,
        max_length=20,
        validation_alias=AliasChoices("hour_slot", "hour"),
    )
    production_shift_incharge: Optional[str] = Field(default=None, max_length=150)
    qa_executive: Optional[str] = Field(default=None, max_length=150)
    hot_end_checker: Optional[str] = Field(default=None, max_length=150)
    machine_operator: Optional[str] = Field(default=None, max_length=150)
    production_shift_incharge_id: Optional[str] = Field(default=None, max_length=50)
    qa_executive_id: Optional[str] = Field(default=None, max_length=50)
    hot_end_checker_id: Optional[str] = Field(default=None, max_length=50)
    machine_operator_id: Optional[str] = Field(default=None, max_length=50)
    rows: List[HourlyHotEndRowPayload]
    # Accepted for backwards-compatibility so existing frontend clients do not break;
    # ignored on Save because recipients come strictly from get_defect_alert_group().
    recipient_user_ids: Optional[List[str]] = None


class HourlyHotEndSaveResponse(BaseModel):
    ok: bool = True
    saved_rows: int
    alerted_defects_count: int = 0
    notified_users_count: int = 0
    notified_users: List[str] = Field(default_factory=list)
    unreachable_recipients: List[DefectAlertRecipientResult] = Field(default_factory=list)
    used_fallback: bool = False
    notification_failed: bool = False
    notification_warning: Optional[str] = None
    staff_saved: bool = False
    staff_warning: Optional[str] = None
    message: str


class HourlyHotEndShiftStaffResponse(BaseModel):
    shift: int
    production_shift_incharge: str = ""
    qa_executive: str = ""
    hot_end_checker: str = ""
    machine_operator: str = ""


class HourlyHotEndSlotEntryResponse(BaseModel):
    hour_slot: str
    shift: str
    section: int
    cavity: str
    mould: str = ""
    weight: str = ""
    defects: List[str] = Field(default_factory=list)
    remark: str = ""


class HourlyHotEndLoadResponse(BaseModel):
    date: date
    machine_no: int
    entries: List[HourlyHotEndSlotEntryResponse]
    shift_staff: List[HourlyHotEndShiftStaffResponse] = Field(default_factory=list)


class HourlyHotEndRangeEntryResponse(HourlyHotEndSlotEntryResponse):
    date: date
    machine_no: int


class HourlyHotEndRangeShiftStaffResponse(HourlyHotEndShiftStaffResponse):
    date: date
    machine_no: int


class HourlyHotEndRangeResponse(BaseModel):
    from_date: date
    to_date: date
    entries: List[HourlyHotEndRangeEntryResponse]
    shift_staff: List[HourlyHotEndRangeShiftStaffResponse] = Field(default_factory=list)


# TEMP-TEST: Response schema for the temporary self-test push endpoint.
class PushTestResponse(BaseModel):
    ok: bool
    sent_count: int
    failed_count: int
    removed_stale_count: int
    detail: str


class JobChangeNotifyRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    machine_no: int = Field(
        ge=1,
        le=4,
        validation_alias=AliasChoices("machine_no", "machine"),
    )
    date: date
    shift: Union[int, str]
    hour_slot: Optional[str] = Field(
        default=None,
        max_length=20,
        validation_alias=AliasChoices("hour_slot", "hour"),
    )
    product: Optional[str] = Field(default=None, max_length=255)
    end_job_time: str = Field(
        min_length=1,
        max_length=30,
        validation_alias=AliasChoices("end_job_time", "endJobTime"),
    )
    new_job: str = Field(
        min_length=1,
        max_length=255,
        validation_alias=AliasChoices("new_job", "newJobBottle", "new_job_bottle"),
    )
    mould_set_no: str = Field(
        min_length=1,
        max_length=100,
        validation_alias=AliasChoices("mould_set_no", "mouldSetNo"),
    )
    start_time: str = Field(
        min_length=1,
        max_length=30,
        validation_alias=AliasChoices("start_time", "newJobStartTime"),
    )


class JobChangeNotifyResponse(BaseModel):
    ok: bool = True
    deduplicated: bool = False
    notified_users_count: int = 0
    notified_users: List[str] = Field(default_factory=list)
    unreachable_recipients: List[DefectAlertRecipientResult] = Field(default_factory=list)
    notification_failed: bool = False
    notification_warning: Optional[str] = None
    message: str


class QualityHourlyHotEndStaffPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    production_shift_incharge: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("production_shift_incharge", "productionShiftIncharge"),
    )
    qa_executive: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("qa_executive", "qaExecutive"),
    )
    hot_end_checker: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("hot_end_checker", "hotEndChecker"),
    )
    machine_operator: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("machine_operator", "machineOperator"),
    )
    production_shift_incharge_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("production_shift_incharge_id", "productionShiftInchargeId"),
    )
    qa_executive_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("qa_executive_id", "qaExecutiveId"),
    )
    hot_end_checker_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("hot_end_checker_id", "hotEndCheckerId"),
    )
    machine_operator_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("machine_operator_id", "machineOperatorId"),
    )


class QualityHourlyHotEndSaveRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    machine_no: int = Field(
        ge=1,
        le=4,
        validation_alias=AliasChoices("machine_no", "machineId", "machine"),
    )
    report_date: date = Field(
        validation_alias=AliasChoices("date", "report_date", "production_date"),
    )
    shift: Union[int, str]
    product: Optional[str] = Field(default=None, max_length=255)
    hour_slot: str = Field(
        min_length=1,
        max_length=20,
        validation_alias=AliasChoices("hour_slot", "hourSlot", "hour"),
    )
    client_id: Optional[str] = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("client_id", "clientId"),
    )
    staff: Optional[QualityHourlyHotEndStaffPayload] = None
    production_shift_incharge: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("production_shift_incharge", "productionShiftIncharge"),
    )
    qa_executive: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("qa_executive", "qaExecutive"),
    )
    hot_end_checker: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("hot_end_checker", "hotEndChecker"),
    )
    machine_operator: Optional[str] = Field(
        default=None,
        max_length=150,
        validation_alias=AliasChoices("machine_operator", "machineOperator"),
    )
    production_shift_incharge_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("production_shift_incharge_id", "productionShiftInchargeId"),
    )
    qa_executive_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("qa_executive_id", "qaExecutiveId"),
    )
    hot_end_checker_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("hot_end_checker_id", "hotEndCheckerId"),
    )
    machine_operator_id: Optional[str] = Field(
        default=None,
        max_length=50,
        validation_alias=AliasChoices("machine_operator_id", "machineOperatorId"),
    )
    rows: List[HourlyHotEndRowPayload]


class QualityHourlyHotEndSaveResponse(BaseModel):
    ok: bool = True
    saved_rows: int
    date: date
    machineId: int
    hourSlot: str
    seq: int
    updatedAt: str
    changedKeys: dict[str, bool] = Field(default_factory=dict)
    message: str


class QualityHourlyChangeoverSaveRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    machine_no: int = Field(
        ge=1,
        le=4,
        validation_alias=AliasChoices("machine_no", "machineId", "machine"),
    )
    report_date: date = Field(
        validation_alias=AliasChoices("date", "report_date", "production_date"),
    )
    shift: Optional[Union[int, str]] = None
    product: Optional[str] = Field(default=None, max_length=255)
    end_job_time: str = Field(
        min_length=1,
        max_length=30,
        validation_alias=AliasChoices("end_job_time", "endJobTime"),
    )
    new_job: str = Field(
        min_length=1,
        max_length=255,
        validation_alias=AliasChoices("new_job", "newJobBottle", "newJob", "new_job_bottle"),
    )
    mould_set_no: str = Field(
        min_length=1,
        max_length=100,
        validation_alias=AliasChoices("mould_set_no", "mouldSetNo"),
    )
    start_time: str = Field(
        min_length=1,
        max_length=30,
        validation_alias=AliasChoices("start_time", "newJobStartTime", "startTime"),
    )
    active_job_id: Optional[str] = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("active_job_id", "activeJobId"),
    )
    client_id: Optional[str] = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("client_id", "clientId"),
    )


class QualityHourlyChangeoverItemResponse(BaseModel):
    date: date
    machineId: int
    shift: Optional[int] = None
    endJobTime: str
    newJobBottle: str
    mouldSetNo: str
    newJobStartTime: str
    activeJobId: str = ""
    product: str = ""


class QualityHourlyChangeoverSaveResponse(BaseModel):
    ok: bool = True
    date: date
    machineId: int
    seq: int
    updatedAt: str
    changeover: QualityHourlyChangeoverItemResponse
    message: str


class QualityHourlyHotEndHydrateEntry(BaseModel):
    date: date
    machineId: int
    hourSlot: str
    shift: str
    section: int
    cavity: str
    mould: str = ""
    mouldTouched: bool = False
    weight: str = ""
    defects: List[str] = Field(default_factory=list)
    remark: str = ""
    product: str = ""


class QualityHourlyHotEndPriorMouldItem(BaseModel):
    date: date
    machineId: int
    hourSlot: str
    section: int
    cavity: str
    mould: str = ""
    mouldTouched: bool = True


class QualityHourlyHotEndHydrateStaff(BaseModel):
    date: date
    machineId: int
    shift: int
    productionShiftIncharge: str = ""
    qaExecutive: str = ""
    hotEndChecker: str = ""
    machineOperator: str = ""


class QualityHourlyHotEndHydrateResponse(BaseModel):
    dates: List[date]
    entries: List[QualityHourlyHotEndHydrateEntry]
    priorMoulds: List[QualityHourlyHotEndPriorMouldItem] = Field(default_factory=list)
    shiftStaff: List[QualityHourlyHotEndHydrateStaff] = Field(default_factory=list)
    changeovers: List[QualityHourlyChangeoverItemResponse] = Field(default_factory=list)
    seqByKey: dict[str, int] = Field(default_factory=dict)
