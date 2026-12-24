// Copyright 2026 OpenObserve Inc.

import type { Component } from "vue";

import Alarm from "~icons/material-symbols/alarm-outline";
import AssistantSparkGlyph from "./AssistantSparkGlyph.vue";
import McpLogo from "./McpLogo.vue";
import SlackLogo from "./SlackLogo.vue";
import ArrowBackIosNew from "~icons/material-symbols/arrow-back-ios-new";
import ArrowDropUp from "~icons/material-symbols/arrow-drop-up";
import ArrowUpward from "~icons/material-symbols/arrow-upward";
import Article from "~icons/material-symbols/article-outline";
import Attachment from "~icons/material-symbols/attachment";
import Stars from "~icons/material-symbols/stars-outline";
import Favorite from "~icons/material-symbols/favorite";
import FavoriteBorder from "~icons/material-symbols/favorite-outline";
import Star from "~icons/material-symbols/star";
import StarOutline from "~icons/material-symbols/star-outline";
import Backpack from "~icons/material-symbols/backpack-outline";
import Block from "~icons/material-symbols/block-outline";
import Bolt from "~icons/material-symbols/bolt-outline";
import Cached from "~icons/material-symbols/cached";
import CalendarMonth from "~icons/material-symbols/calendar-month-outline";
import Campaign from "~icons/material-symbols/campaign-outline";
import Cancel from "~icons/material-symbols/cancel-outline";
import Redeem from "~icons/material-symbols/redeem";
import ReceiptLong from "~icons/material-symbols/receipt-long-outline";
import Category from "~icons/material-symbols/category-outline";
import Backup from "~icons/material-symbols/backup-outline";
import Cloud from "~icons/material-symbols/cloud-outline";
import CloudOff from "~icons/material-symbols/cloud-off-outline";
import Code from "~icons/material-symbols/code";
import CompareArrows from "~icons/material-symbols/compare-arrows";
import ContentPaste from "~icons/material-symbols/content-paste";
import EditNote from "~icons/material-symbols/edit-note-outline";
import Event from "~icons/material-symbols/event-outline";
import EventAvailable from "~icons/material-symbols/event-available-outline";
import EventBusy from "~icons/material-symbols/event-busy-outline";
import Extension from "~icons/material-symbols/extension-outline";
import UploadFile from "~icons/material-symbols/upload-file-outline";
import FormatListBulleted from "~icons/material-symbols/format-list-bulleted";
import FormatBold from "~icons/material-symbols/format-bold";
import FormatItalic from "~icons/material-symbols/format-italic";
import Fullscreen from "~icons/material-symbols/fullscreen";
import GroupWork from "~icons/material-symbols/group-work-outline";
import GroupAdd from "~icons/material-symbols/group-add-outline";
import Groups from "~icons/material-symbols/groups-outline";
import HowToReg from "~icons/material-symbols/how-to-reg-outline";
import History from "~icons/material-symbols/history";
import InfoFilled from "~icons/material-symbols/info";
import AccountBalance from "~icons/material-symbols/account-balance-outline";
import Draft from "~icons/material-symbols/draft-outline";
import DriveFileMove from "~icons/material-symbols/drive-file-move-outline";
import Inventory2 from "~icons/material-symbols/inventory-2-outline";
import Package2 from "~icons/material-symbols/package-2";
import Wifi from "~icons/material-symbols/wifi";
import Javascript from "~icons/material-symbols/javascript";
import Keep from "~icons/material-symbols/keep";
import KeepOutline from "~icons/material-symbols/keep-outline";
import KeyboardArrowDown from "~icons/material-symbols/keyboard-arrow-down";
import KeyboardDoubleArrowDown from "~icons/material-symbols/keyboard-double-arrow-down";
import KeyboardDoubleArrowLeft from "~icons/material-symbols/keyboard-double-arrow-left";
import KeyboardDoubleArrowRight from "~icons/material-symbols/keyboard-double-arrow-right";
import KeyboardDoubleArrowUp from "~icons/material-symbols/keyboard-double-arrow-up";
import Language from "~icons/material-symbols/language";
import Link from "~icons/material-symbols/link";
import LinkOff from "~icons/material-symbols/link-off";
import LocationOn from "~icons/material-symbols/location-on-outline";
import OrganizationIcon from "~icons/octicon/organization-16";
import Pause from "~icons/material-symbols/pause-outline";
import PauseCircleFilled from "~icons/material-symbols/pause-circle-outline";
import PersonAdd from "~icons/material-symbols/person-add-outline";
import PlayArrow from "~icons/material-symbols/play-arrow-outline";
import Preview from "~icons/material-symbols/preview-outline";
import QueryStats from "~icons/material-symbols/query-stats";
import Replay from "~icons/material-symbols/replay";
import Replay10 from "~icons/material-symbols/replay-10";
import Forward10 from "~icons/material-symbols/forward-10";
import Schedule from "~icons/material-symbols/schedule-outline";
import Science from "~icons/material-symbols/science-outline";
import Send from "~icons/material-symbols/send-outline";
import Share from "~icons/material-symbols/share-outline";
import Shield from "~icons/material-symbols/shield-outline";
import ShowChart from "~icons/material-symbols/show-chart";
import Timeline from "~icons/material-symbols/timeline";
import Tune from "~icons/material-symbols/tune";
import WarningFilled from "~icons/material-symbols/warning";
import PrecisionManufacturing from "~icons/material-symbols/precision-manufacturing-outline";
import Workspaces from "~icons/material-symbols/workspaces-outline";
import WorkspacePremium from "~icons/material-symbols/workspace-premium-outline";
import UnfoldLess from "~icons/material-symbols/unfold-less";
import LeftPanelClose from "~icons/material-symbols/left-panel-close";
import LeftPanelOpen from "~icons/material-symbols/left-panel-open";
import PinDrop from "~icons/material-symbols/pin-drop-outline";
import Reorder from "~icons/material-symbols/reorder";
import FirstPage from "~icons/material-symbols/first-page";
import LastPage from "~icons/material-symbols/last-page";
import AccessTime from "~icons/material-symbols/schedule-outline";
import Activity from "~icons/material-symbols/vital-signs";
import AlignLeft from "~icons/material-symbols/format-align-left";
import AlignRight from "~icons/material-symbols/format-align-right";
import AllInclusive from "~icons/material-symbols/all-inclusive";
import Apps from "~icons/material-symbols/apps";
import AssignmentTurnedIn from "~icons/material-symbols/assignment-turned-in-outline";
import Bookmark from "~icons/material-symbols/bookmark-outline";
import BookmarkAdd from "~icons/material-symbols/bookmark-add-outline";
import Build from "~icons/material-symbols/build-outline";
import Business from "~icons/material-symbols/business-center-outline";
import Chat from "~icons/material-symbols/chat-outline";
import CheckBoxIcon from "~icons/material-symbols/check-box-outline";
import CloseFullscreen from "~icons/material-symbols/close-fullscreen";
import DataObject from "~icons/material-symbols/data-object";
import Database from "~icons/material-symbols/database-outline";
import Dns from "~icons/material-symbols/dns-outline";
import ForkRight from "~icons/material-symbols/fork-right";
import Graph1Icon from "~icons/material-symbols/graph-1";
import Graph2Icon from "~icons/material-symbols/graph-2";
import Whatshot from "~icons/material-symbols/whatshot-outline";
import PsychologyIcon from "~icons/material-symbols/psychology-outline";
import Key from "~icons/material-symbols/key-outline";
import AdminPanelSettings from "~icons/material-symbols/admin-panel-settings-outline";
import FactCheck from "~icons/material-symbols/fact-check-outline";
import AltRoute from "~icons/material-symbols/alt-route";
import Emergency from "~icons/material-symbols/emergency-outline";
import Compress from "~icons/material-symbols/compress";
import Pattern from "~icons/material-symbols/pattern";
import CallMerge from "~icons/material-symbols/call-merge";
import AutoGraph from "~icons/material-symbols/auto-graph";
import PlayCircleFilled from "~icons/material-symbols/play-circle-outline";
import Pets from "~icons/material-symbols/pets";
import MonitorHeart from "~icons/material-symbols/monitor-heart-outline";
import Dataset from "~icons/material-symbols/dataset-outline";
import FolderOpen from "~icons/material-symbols/folder-open-outline";
import Folder from "~icons/material-symbols/folder";
import FolderOutline from "~icons/material-symbols/folder-outline";
import Widgets from "~icons/material-symbols/widgets-outline";
import Lan from "~icons/material-symbols/lan-outline";
import TrendingUpFilled from "~icons/material-symbols/trending-up";
import ViewInAr from "~icons/material-symbols/view-in-ar-outline";
import Input from "~icons/material-symbols/input";
import Transform from "~icons/material-symbols/transform";
import FullscreenExit from "~icons/material-symbols/fullscreen-exit";
import FitScreen from "~icons/material-symbols/fit-screen";
import CenterFocusWeak from "~icons/material-symbols/center-focus-weak-outline";
import Group from "~icons/material-symbols/group-outline";
import HourglassEmpty from "~icons/material-symbols/hourglass-empty";
import Label from "~icons/material-symbols/label-outline";
import Layers from "~icons/material-symbols/layers-outline";
import Public from "~icons/material-symbols/public";
import Mail from "~icons/material-symbols/mail-outline";
import MarkEmailUnread from "~icons/material-symbols/mark-email-unread-outline";
import ManageSearch from "~icons/material-symbols/manage-search";
import Merge from "~icons/material-symbols/merge";
import Mic from "~icons/material-symbols/mic-outline";
import MicOff from "~icons/material-symbols/mic-off-outline";
import MoreHoriz from "~icons/material-symbols/more-horiz";
import Notifications from "~icons/material-symbols/notifications-outline";
import OpenInFull from "~icons/material-symbols/open-in-full";
import PlayCircle from "~icons/material-symbols/play-circle-outline";
import SmartToy from "~icons/material-symbols/smart-toy-outline";
import Terminal from "~icons/material-symbols/terminal";
import Speed from "~icons/material-symbols/speed-outline";
import TrackChanges from "~icons/material-symbols/track-changes";
import LocalFireDepartment from "~icons/material-symbols/local-fire-department";
import StopCircle from "~icons/material-symbols/stop-circle-outline";
import Storage from "~icons/material-symbols/storage";
import TableChart from "~icons/material-symbols/table-chart-outline";
import TimerIcon from "~icons/material-symbols/timer-outline";
import Title from "~icons/material-symbols/title";
import TrendingUp from "~icons/material-symbols/trending-up";
import Undo from "~icons/material-symbols/undo";
import UnfoldMore from "~icons/material-symbols/unfold-more";
import ZoomIn from "~icons/material-symbols/zoom-in";
import ZoomOut from "~icons/material-symbols/zoom-out";
import Upload from "~icons/material-symbols/upload";
import VerifiedUser from "~icons/material-symbols/verified-user-outline";
import Webhook from "~icons/material-symbols/webhook";
import MenuBook from "~icons/material-symbols/menu-book-outline";
import AddCircleIcon from "~icons/material-symbols/add-circle-outline";
import AdsClickIcon from "~icons/material-symbols/ads-click";
import DoNotDisturbOnIcon from "~icons/material-symbols/do-not-disturb-on-outline";
import LibraryAddIcon from "~icons/material-symbols/library-add-outline";
import AnalyticsIcon from "~icons/material-symbols/analytics-outline";
import ArrowBackIosIcon from "~icons/material-symbols/arrow-back-ios";
import ArrowForwardIosIcon from "~icons/material-symbols/arrow-forward-ios";
import ArrowRightIcon from "~icons/material-symbols/arrow-right";
import ArrowRightAltIcon from "~icons/material-symbols/arrow-right-alt";
import AssessmentIcon from "~icons/material-symbols/analytics-outline";
import AssignmentIcon from "~icons/material-symbols/assignment-outline";
import AttachFileIcon from "~icons/material-symbols/attach-file";
import AttachMoneyIcon from "~icons/material-symbols/attach-money";
import SoundSampler from "~icons/material-symbols/sound-sampler";
import ClockLoader20 from "~icons/material-symbols/clock-loader-20";
import DataInfoAlert from "~icons/material-symbols/data-info-alert";
import FunctionIcon from "~icons/material-symbols/function";
import ListIcon from "~icons/material-symbols/list";
import NumbersIcon from "~icons/material-symbols/123";
import PaidIcon from "~icons/material-symbols/paid-outline-rounded";
import AutorenewIcon from "~icons/material-symbols/autorenew";
import ProgressActivityIcon from "~icons/material-symbols/progress-activity";
import CardGiftcardIcon from "~icons/material-symbols/redeem";
import CheckCircleOutline from "~icons/material-symbols/check-circle-outline";
import CircleIcon from "~icons/material-symbols/circle-outline";
import CloudDoneIcon from "~icons/material-symbols/cloud-done-outline";
import CloudUploadIcon from "~icons/material-symbols/backup-outline";
import CodeOffIcon from "~icons/material-symbols/code-off";
import ColorLensIcon from "~icons/material-symbols/palette-outline";
import ColorizeIcon from "~icons/material-symbols/colorize-outline";
import CompareIcon from "~icons/material-symbols/compare";
import CorporateFareIcon from "~icons/material-symbols/corporate-fare";
import DashboardCustomizeIcon from "~icons/material-symbols/dashboard-customize-outline";
import DataUsageIcon from "~icons/material-symbols/data-usage";
import DeleteSweepIcon from "~icons/material-symbols/delete-sweep-outline";
import DockToRightIcon from "~icons/material-symbols/dock-to-right";
import DragIndicatorIcon from "~icons/material-symbols/drag-indicator";
import EventNoteIcon from "~icons/material-symbols/event-note-outline";
import ExitToAppIcon from "~icons/material-symbols/exit-to-app";
import ExpandAllIcon from "~icons/material-symbols/expand-all";
import FastForwardIcon from "~icons/material-symbols/fast-forward-outline";
import FastRewindIcon from "~icons/material-symbols/fast-rewind-outline";
import FiberManualRecordIcon from "~icons/material-symbols/fiber-manual-record-outline";
import FileDownloadIcon from "~icons/material-symbols/download";
import FilterAltIcon from "~icons/material-symbols/filter-alt-outline";
import FlagIcon from "~icons/material-symbols/flag-outline";
import FormatListNumberedIcon from "~icons/material-symbols/format-list-numbered";
import ForumIcon from "~icons/material-symbols/forum-outline";
import FunctionsIcon from "~icons/material-symbols/functions";
import GridOnIcon from "~icons/material-symbols/grid-on-outline";
import HelpIcon from "~icons/material-symbols/help-outline";
import HistoryToggleOffIcon from "~icons/material-symbols/history-toggle-off";
import HubIcon from "~icons/material-symbols/hub-outline";
import ImageIcon from "~icons/material-symbols/image-outline";
import KeyboardArrowRightIcon from "~icons/material-symbols/chevron-right";
import KeyboardArrowUpIcon from "~icons/material-symbols/keyboard-arrow-up";
import LightbulbIcon from "~icons/material-symbols/lightbulb-outline";
import LoginIcon from "~icons/material-symbols/login";
import MonetizationOnIcon from "~icons/material-symbols/paid-outline-rounded";
import NoteAddIcon from "~icons/material-symbols/note-add-outline";
import PaletteIcon from "~icons/material-symbols/palette-outline";
import PaymentsIcon from "~icons/material-symbols/payments-outline";
import WaterDropIcon from "~icons/material-symbols/water-drop-outline";
import PrintIcon from "~icons/material-symbols/print-outline";
import RemoveIcon from "~icons/material-symbols/remove";
import ReportProblemIcon from "~icons/material-symbols/report-outline";
import RestartAltIcon from "~icons/material-symbols/restart-alt";
import RocketLaunchIcon from "~icons/material-symbols/rocket-launch-outline";
import RuleIcon from "~icons/material-symbols/rule";
import RunningWithErrorsIcon from "~icons/material-symbols/error-outline";
import SaveIcon from "~icons/material-symbols/save-outline";
import SavedSearchIcon from "~icons/material-symbols/saved-search";
import SearchOffIcon from "~icons/material-symbols/search-off";
import SecurityIcon from "~icons/material-symbols/shield-outline";
import SentimentVeryDissatisfiedIcon from "~icons/material-symbols/mood-bad-outline";
import AddReactionIcon from "~icons/material-symbols/add-reaction-outline";
import StopIcon from "~icons/material-symbols/stop-outline";
import SwapHorizIcon from "~icons/material-symbols/swap-horiz";
import SwapVertIcon from "~icons/material-symbols/swap-vert";
import SyncIcon from "~icons/material-symbols/sync-outline";
import SyncDisabledIcon from "~icons/material-symbols/sync-disabled";
import SyncProblemIcon from "~icons/material-symbols/sync-problem-outline";
import TableViewIcon from "~icons/material-symbols/table-view-outline";
import TagIcon from "~icons/material-symbols/tag";
import TaskAltIcon from "~icons/material-symbols/task-alt";
import TextFieldsIcon from "~icons/material-symbols/text-fields";
import ThumbDownFilledIcon from "~icons/material-symbols/thumb-down";
import ThumbDownOffAltIcon from "~icons/material-symbols/thumb-down-outline";
import ThumbUpFilledIcon from "~icons/material-symbols/thumb-up";
import ThumbUpOffAltIcon from "~icons/material-symbols/thumb-up-outline";
import PersonPinCircleIcon from "~icons/material-symbols/person-pin-circle-outline";
import ToggleOffIcon from "~icons/material-symbols/toggle-off-outline";
import TrendingDownIcon from "~icons/material-symbols/trending-down";
import TrendingFlatIcon from "~icons/material-symbols/trending-flat";
import TroubleshootIcon from "~icons/material-symbols/troubleshoot";
import UpdateIcon from "~icons/material-symbols/update";
import TvIcon from "~icons/material-symbols/tv-outline";
import VerifiedIcon from "~icons/material-symbols/verified-outline";
import ViewColumnIcon from "~icons/material-symbols/view-column-outline";
import VolumeOffIcon from "~icons/material-symbols/volume-off-outline";
import VolumeUpIcon from "~icons/material-symbols/volume-up-outline";
import WarningAmberIcon from "~icons/material-symbols/warning-outline";
import WrapTextIcon from "~icons/material-symbols/wrap-text";
import RadioButtonUnchecked from "~icons/material-symbols/radio-button-unchecked";
import RadioButtonChecked from "~icons/material-symbols/radio-button-checked";
import ComputerIcon from "~icons/material-symbols/computer-outline";
import TabletIcon from "~icons/material-symbols/tablet-outline";
import SmartphoneIcon from "~icons/material-symbols/smartphone-outline";
import TouchApp from "~icons/material-symbols/touch-app";
import NetworkCheck from "~icons/material-symbols/network-check";
import CloudDownload from "~icons/material-symbols/cloud-download";
import CallMade from "~icons/material-symbols/call-made";
import SubdirectoryArrowRight from "~icons/material-symbols/subdirectory-arrow-right";
import CallReceived from "~icons/material-symbols/call-received";
import Inbox from "~icons/material-symbols/inbox-outline";
import StarRate from "~icons/material-symbols/star-rate-outline";
import CardMembership from "~icons/material-symbols/card-membership-outline";
import Domain from "~icons/material-symbols/domain";
import DataArray from "~icons/material-symbols/data-array";
import Mouse from "~icons/material-symbols/mouse-outline";
import Plagiarism from "~icons/material-symbols/plagiarism-outline";
import Redo from "~icons/material-symbols/redo";
import Tab from "~icons/material-symbols/tab-outline";
import Web from "~icons/material-symbols/web";
import AndroidIcon from "~icons/material-symbols/android";
import PhoneIphoneIcon from "~icons/material-symbols/phone-iphone-outline";
import CallIcon from "~icons/material-symbols/call-outline";
import OpenInBrowser from "~icons/material-symbols/open-in-browser";
import PictureInPicture from "~icons/material-symbols/picture-in-picture-alt-outline";
import StackedLineChart from "~icons/material-symbols/stacked-line-chart";
import Keyboard from "~icons/material-symbols/keyboard";
import Checklist from "~icons/material-symbols/checklist";
import PhotoCamera from "~icons/material-symbols/photo-camera-outline";
import SmartDisplay from "~icons/material-symbols/smart-display-outline";
import SensorsOff from "~icons/material-symbols/sensors-off-outline";
import RepeatIcon from "~icons/material-symbols/repeat";
import BugReportIcon from "~icons/material-symbols/bug-report-outline";
import ApiIcon from "~icons/material-symbols/api";
import ShoppingCartIcon from "~icons/material-symbols/shopping-cart-outline";
import DeployedCodeIcon from "~icons/material-symbols/deployed-code-outline";
import RouterIcon from "~icons/material-symbols/router-outline";
import SupportAgentIcon from "~icons/material-symbols/support-agent";
import CloudSyncIcon from "~icons/material-symbols/cloud-sync-outline";
import AddCommentIcon from "~icons/material-symbols/add-comment-outline";
import AutoFixHighIcon from "~icons/material-symbols/auto-fix-high";
import RemoveCircleOutlineIcon from "~icons/material-symbols/do-not-disturb-on-outline";
import PushPinIcon from "~icons/material-symbols/push-pin-outline";
import PushPinFilledIcon from "~icons/material-symbols/push-pin";
import UnpinIcon from "~icons/material-symbols/keep-off-outline";
import Sensors from "~icons/material-symbols/sensors";
import NotificationsOff from "~icons/material-symbols/notifications-off-outline";

// Non-core icons split into a single lazy chunk so the entry bundle stays lean.
export const lazyIconRegistry = {
  Alarm,
  AssistantSparkGlyph,
  McpLogo,
  SlackLogo,
  ArrowBackIosNew,
  ArrowDropUp,
  ArrowUpward,
  Article,
  Attachment,
  Stars,
  Favorite,
  FavoriteBorder,
  Star,
  StarOutline,
  Backpack,
  Block,
  Bolt,
  Cached,
  CalendarMonth,
  Campaign,
  Cancel,
  Redeem,
  ReceiptLong,
  Category,
  Backup,
  Cloud,
  CloudOff,
  Code,
  CompareArrows,
  ContentPaste,
  EditNote,
  Event,
  EventAvailable,
  EventBusy,
  Extension,
  UploadFile,
  FormatListBulleted,
  FormatBold,
  FormatItalic,
  Fullscreen,
  GroupWork,
  GroupAdd,
  Groups,
  HowToReg,
  History,
  InfoFilled,
  AccountBalance,
  Draft,
  DriveFileMove,
  Inventory2,
  Package2,
  Wifi,
  Javascript,
  Keep,
  KeepOutline,
  KeyboardArrowDown,
  KeyboardDoubleArrowDown,
  KeyboardDoubleArrowLeft,
  KeyboardDoubleArrowRight,
  KeyboardDoubleArrowUp,
  Language,
  Link,
  LinkOff,
  LocationOn,
  OrganizationIcon,
  Pause,
  PauseCircleFilled,
  PersonAdd,
  PlayArrow,
  Preview,
  QueryStats,
  Replay,
  Replay10,
  Forward10,
  Schedule,
  Science,
  Send,
  Share,
  Shield,
  ShowChart,
  Timeline,
  Tune,
  WarningFilled,
  PrecisionManufacturing,
  Workspaces,
  WorkspacePremium,
  UnfoldLess,
  LeftPanelClose,
  LeftPanelOpen,
  PinDrop,
  Reorder,
  FirstPage,
  LastPage,
  AccessTime,
  Activity,
  AlignLeft,
  AlignRight,
  AllInclusive,
  Apps,
  AssignmentTurnedIn,
  Bookmark,
  BookmarkAdd,
  Build,
  Business,
  Chat,
  CheckBoxIcon,
  CloseFullscreen,
  DataObject,
  Database,
  Dns,
  ForkRight,
  Graph1Icon,
  Graph2Icon,
  Whatshot,
  PsychologyIcon,
  Key,
  AdminPanelSettings,
  FactCheck,
  AltRoute,
  Emergency,
  Compress,
  Pattern,
  CallMerge,
  AutoGraph,
  PlayCircleFilled,
  Pets,
  MonitorHeart,
  Dataset,
  FolderOpen,
  Folder,
  FolderOutline,
  Widgets,
  Lan,
  TrendingUpFilled,
  ViewInAr,
  Input,
  Transform,
  FullscreenExit,
  FitScreen,
  CenterFocusWeak,
  Group,
  HourglassEmpty,
  Label,
  Layers,
  Public,
  Mail,
  MarkEmailUnread,
  ManageSearch,
  Merge,
  Mic,
  MicOff,
  MoreHoriz,
  Notifications,
  OpenInFull,
  PlayCircle,
  SmartToy,
  Terminal,
  Speed,
  TrackChanges,
  LocalFireDepartment,
  StopCircle,
  Storage,
  TableChart,
  TimerIcon,
  Title,
  TrendingUp,
  Undo,
  UnfoldMore,
  ZoomIn,
  ZoomOut,
  Upload,
  VerifiedUser,
  Webhook,
  MenuBook,
  AddCircleIcon,
  AdsClickIcon,
  DoNotDisturbOnIcon,
  LibraryAddIcon,
  AnalyticsIcon,
  ArrowBackIosIcon,
  ArrowForwardIosIcon,
  ArrowRightIcon,
  ArrowRightAltIcon,
  AssessmentIcon,
  AssignmentIcon,
  AttachFileIcon,
  AttachMoneyIcon,
  SoundSampler,
  ClockLoader20,
  DataInfoAlert,
  FunctionIcon,
  ListIcon,
  NumbersIcon,
  PaidIcon,
  AutorenewIcon,
  ProgressActivityIcon,
  CardGiftcardIcon,
  CheckCircleOutline,
  CircleIcon,
  CloudDoneIcon,
  CloudUploadIcon,
  CodeOffIcon,
  ColorLensIcon,
  ColorizeIcon,
  CompareIcon,
  CorporateFareIcon,
  DashboardCustomizeIcon,
  DataUsageIcon,
  DeleteSweepIcon,
  DockToRightIcon,
  DragIndicatorIcon,
  EventNoteIcon,
  ExitToAppIcon,
  ExpandAllIcon,
  FastForwardIcon,
  FastRewindIcon,
  FiberManualRecordIcon,
  FileDownloadIcon,
  FilterAltIcon,
  FlagIcon,
  FormatListNumberedIcon,
  ForumIcon,
  FunctionsIcon,
  GridOnIcon,
  HelpIcon,
  HistoryToggleOffIcon,
  HubIcon,
  ImageIcon,
  KeyboardArrowRightIcon,
  KeyboardArrowUpIcon,
  LightbulbIcon,
  LoginIcon,
  MonetizationOnIcon,
  NoteAddIcon,
  PaletteIcon,
  PaymentsIcon,
  WaterDropIcon,
  PrintIcon,
  RemoveIcon,
  ReportProblemIcon,
  RestartAltIcon,
  RocketLaunchIcon,
  RuleIcon,
  RunningWithErrorsIcon,
  SaveIcon,
  SavedSearchIcon,
  SearchOffIcon,
  SecurityIcon,
  SentimentVeryDissatisfiedIcon,
  AddReactionIcon,
  StopIcon,
  SwapHorizIcon,
  SwapVertIcon,
  SyncIcon,
  SyncDisabledIcon,
  SyncProblemIcon,
  TableViewIcon,
  TagIcon,
  TaskAltIcon,
  TextFieldsIcon,
  ThumbDownFilledIcon,
  ThumbDownOffAltIcon,
  ThumbUpFilledIcon,
  ThumbUpOffAltIcon,
  PersonPinCircleIcon,
  ToggleOffIcon,
  TrendingDownIcon,
  TrendingFlatIcon,
  TroubleshootIcon,
  UpdateIcon,
  TvIcon,
  VerifiedIcon,
  ViewColumnIcon,
  VolumeOffIcon,
  VolumeUpIcon,
  WarningAmberIcon,
  WrapTextIcon,
  RadioButtonUnchecked,
  RadioButtonChecked,
  ComputerIcon,
  TabletIcon,
  SmartphoneIcon,
  TouchApp,
  NetworkCheck,
  CloudDownload,
  CallMade,
  SubdirectoryArrowRight,
  CallReceived,
  Inbox,
  StarRate,
  CardMembership,
  Domain,
  DataArray,
  Mouse,
  Plagiarism,
  Redo,
  Tab,
  Web,
  AndroidIcon,
  PhoneIphoneIcon,
  CallIcon,
  OpenInBrowser,
  PictureInPicture,
  StackedLineChart,
  Keyboard,
  Checklist,
  PhotoCamera,
  SmartDisplay,
  SensorsOff,
  RepeatIcon,
  BugReportIcon,
  ApiIcon,
  ShoppingCartIcon,
  DeployedCodeIcon,
  RouterIcon,
  SupportAgentIcon,
  CloudSyncIcon,
  AddCommentIcon,
  AutoFixHighIcon,
  RemoveCircleOutlineIcon,
  PushPinIcon,
  PushPinFilledIcon,
  UnpinIcon,
  Sensors,
  NotificationsOff,
} as const satisfies Record<string, Component>;
