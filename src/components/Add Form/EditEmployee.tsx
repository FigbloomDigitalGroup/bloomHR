import { useNavigate, useParams } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { X, Save, ArrowLeft, Plus, AlertCircle, Users, Check, PencilLine, Trash2, IdCard } from 'lucide-react';
import { motion } from 'framer-motion';
import { supabase } from '../../lib/supabase';
import toast from 'react-hot-toast';
import { describeSaveError, isValidPhone, summarizeErrors } from '../../lib/formValidation';
import { NOT_SAVED_NO_ACCESS, requireUpdatedRows } from '../../lib/requireUpdated';
import { removeEmployeePhoto } from '../../lib/onboarding';
import EmployerPayFields from '../Onboarding/EmployerPayFields';
import BankBranchFields from '../Onboarding/BankBranchFields';
import DeleteEmployeeModal from '../Employees/DeleteEmployeeModal';
import { Database } from '../../types/supabase';
import GlowButton from '../UI/GlowButton';
import { User, Briefcase, CreditCard, Phone, MapPin } from 'lucide-react';
import SearchableDropdown from '../UI/SearchableDropdown';
import DepartmentPicker from '../UI/DepartmentPicker';
import BranchPicker from '../UI/BranchPicker';
import { useBranches } from '../../hooks/useBranches';
import { usePayCurrencies } from '../../hooks/usePayCurrencies';
import { payCurrencyOf } from '../../lib/payroll/usdPay';
import { employeeBranch } from '../../lib/branches';
import { tidyCountry } from '../../lib/payroll/countries';
import { fieldProblem, taxNumberLabel, taxNumberPlaceholder } from '../../lib/onboardingValidation';
import EmployeePicker from '../UI/EmployeePicker';
import { useEmployeeDirectory } from '../../hooks/useEmployeeDirectory';
import { employeeTypeOptions } from '../../lib/employmentTypes';
import { STARTER_DEPARTMENTS, ensureBranchListed, loadEmployeeFieldValues, optionsWithStarters } from '../../lib/employeeOptions';
import ModuleGate from '../ProtectedRoutes/ModuleGate';
import { usePermissions } from '../../hooks/usePermissions';
import CompanyRolePicker, { RolePick, STAFF_PICK } from '../UI/CompanyRolePicker';
import { sendInvitation } from '../../lib/employeeInvite';
import { PAYMENT_METHODS, paymentMethodOption } from '../../lib/paymentMethods';
import { useJobGroups } from '../../hooks/useJobGroups';
import JobGroupPicker from './JobGroupPicker';
import { lockedPayFields } from '../../lib/jobGroups';
import { activeTitleNames, useJobTitles } from '../../hooks/useJobTitles';

import { confirmDialog } from '../../lib/confirmDialog';
import { LoaderBlock } from '../UI/FigbloomLoader';
import WorkArrangementField from '../Attendance/WorkArrangementField';
import StaffIdCardDialog from '../StaffIdCard/StaffIdCardDialog';
import { STAFF_ID_CARDS_MODULE } from '../../lib/staffIdCards';
import type { WorkArrangement } from '../../lib/attendance';
type Employee = Database['public']['Tables']['employees']['Row'] & {
  'SHIF Number'?: string | null;
  'NSSF Number'?: string | null;
  'Tax PIN'?: string | null;
  NITA?: string | null;
  HELB?: string | null;
  // org structure (20261016200000): the department and who they report to
  department_id?: string | null;
  reports_to_id?: string | null;
  // the branch (20261020500000): an office in a country; null = the default branch
  branch_id?: string | null;
  // Tanzania payroll (20261021000000, FIG-905); the TRA TIN and NSSF number are in "Tax PIN" and "NSSF Number"
  heslb_borrower?: boolean | null;
  heslb_index_number?: string | null;
  secondary_employment?: boolean | null;
  // where they clock in from (20261024100000, FIG-1200): HR only
  work_arrangement?: WorkArrangement | null;
  remote_days?: number[] | null;
};

type DropdownOptions = {
  employmentTypes: string[];
  branches: string[];
  jobLevels: string[];
  jobGroup: string[];
  office: string[];
  jobTitles: string[];
  supervisors: string[];
  paymentMethods: string[];
  genders: string[];
};

type EmergencyContact = {
  name: string;
  relationship: string;
  phone: string;
  email?: string;
};

type Dependent = {
  name: string;
  relationship: string;
  dateOfBirth?: string;
};

type StatutoryDeduction = {
  name: string;
  number: string;
  isActive: boolean;
};

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const idNumberRegex = /^[0-9]{6,12}$/;
const passportRegex = /^[A-Za-z0-9]{6,12}$/;
const nhifRegex = /^[0-9]{8,10}$/;
const nssfRegex = /^[0-9]{9}$/;
const kraPinRegex = /^[A-Z]{1}[0-9]{9}[A-Z]{1}$/;
const nitaRegex = /^[A-Za-z0-9]{6,12}$/;
const helbRegex = /^[A-Za-z0-9]{6,12}$/;

const EditEmployeePage = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  // by the modules of the person's role (FIG-827), as AddEmployeePage: HR administration shows the salary section and
  // Delete, Payroll as well sets the basic salary; removing someone's login is user-account administration
  const { hasPermission } = usePermissions();
  const seesSalarySection = hasPermission('hr-admin');
  const setsBasicSalary = hasPermission('hr-admin') && hasPermission('payroll');
  const mayRemoveLogin = hasPermission('role-permissions');
  // invite them to the app with one of the company's roles (for someone added without a login)
  const [inviteAs, setInviteAs] = useState<RolePick>(STAFF_PICK);
  const [inviting, setInviting] = useState(false);
  const invite = async () => {
    setInviting(true);
    const outcome = await sendInvitation(employee['Work Email'], inviteAs.role, inviteAs.companyRoleId);
    setInviting(false);
    if (outcome.status === 'sent') toast.success(`Invitation sent to ${outcome.email}`);
    else if (outcome.status === 'member') toast.success(`${outcome.email} already has access to this company`);
    else if (outcome.status === 'not-emailed') toast.error(`The invitation was made but not emailed: ${outcome.reason}`);
    else toast.error(outcome.reason);
  };
  // the company's job groups (null when this person may not see them: the free-text "Job Group" stays)
  const jobGroups = useJobGroups();
  const jobTitles = useJobTitles();
  const [deleting, setDeleting] = useState(false);
  // the employee's staff ID card (the staff-id-cards module)
  const [showIdCard, setShowIdCard] = useState(false);

  const [employee, setEmployee] = useState<Partial<Employee>>({});
  // the "Reports to" picker works by employee number; reports_to_id is what is saved
  const { employees: directory } = useEmployeeDirectory();
  // the employee's branch's country (FIG-905): "Tax PIN" and "NSSF Number" hold that country's numbers (a KRA PIN, a
  // TRA TIN or a URA TIN), checked as the database checks them; someone in Tanzania has Tanzania's payroll details too
  const { branches: companyBranches } = useBranches();
  const payrollCountry = tidyCountry(employeeBranch(employee as Record<string, unknown>, companyBranches)?.country) || 'Kenya';
  const inTanzania = payrollCountry === 'Tanzania';
  // the currency the employee is paid in (FIG-906): their country's, or USD when the company pays it in USD
  const { payCurrencies } = usePayCurrencies();
  const payCurrency = payCurrencyOf(payrollCountry, payCurrencies);
  const numberLabel = (name: string) => (name === 'Tax PIN' ? `Tax PIN (${taxNumberLabel(payrollCountry)})` : name);
  const reportsToNumber = directory.find((e) => e.id && e.id === employee.reports_to_id)?.employeeNumber || '';
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [dropdownOptions, setDropdownOptions] = useState<DropdownOptions>({
    employmentTypes: [],
    branches: [],
    jobLevels: [],
    jobGroup: [],
    office: [],
    jobTitles: [],
    supervisors: [],
    paymentMethods: [...PAYMENT_METHODS],
    genders: ['Male', 'Female', 'Other']
  });
  const [activeTab, setActiveTab] = useState('personal');
  const [emergencyContact, setEmergencyContact] = useState<EmergencyContact>({ name: '', relationship: '', phone: '', email: '' });
  // next of kin: an onboarding essential, so HR can type it in for someone who never sends their form
  const [nextOfKin, setNextOfKin] = useState({ name: '', relationship: '', phone: '' });
  const [dependents, setDependents] = useState<Dependent[]>([]);
  const [statutoryDeductions, setStatutoryDeductions] = useState<StatutoryDeduction[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isEditMode, setIsEditMode] = useState(false);
  // someone from Figbloom Ministry (ERP/MINISTRY_HR_CONTRACT.md 3): their name, job title and (when Ministry shared it)
  // country are Ministry's, read-only here; the database refuses changes too (employees_ministry_fields_guard)
  const [fromMinistry, setFromMinistry] = useState<{ countryShared: boolean } | null>(null);

  useEffect(() => {
    const fetchData = async () => {
      try {
        setLoading(true);
        setError(null);

        // Fetch employee data
        const { data: empData, error: empError } = await supabase
          .from('employees')
          .select('*')
          .eq('Employee Number', id)
          .single();

        if (empError) throw empError;
        if (!empData) throw new Error('Employee not found');

        const { data: link } = await supabase
          .from('external_people')
          .select('source, country_shared')
          .eq('employee_number', id)
          .eq('source', 'ministry')
          .maybeSingle();
        setFromMinistry(link ? { countryShared: link.country_shared === true } : null);

        // Fetch dropdown options
        const values = await loadEmployeeFieldValues('employees');

        // Fetch emergency contact (single contact)
        const { data: contacts } = await supabase
          .from('emergency_contact')
          .select('*')
          .eq('Employee Number', id)
          .limit(1)
          .single();

        const { data: kin } = await supabase
          .from('next_of_kin')
          .select('full_name, relationship, phone_number')
          .eq('Employee Number', id)
          .maybeSingle();

        // Fetch dependents
        const { data: deps } = await supabase
          .from('dependents')
          .select('*')
          .eq('Employee Number', id);

        // Set default statutory deductions
        const defaultDeductions = [
          { name: 'SHIF Number', number: empData['SHIF Number'] || '', isActive: !!empData['SHIF Number'] },
          { name: 'NSSF Number', number: empData['NSSF Number'] || '', isActive: !!empData['NSSF Number'] },
          { name: 'Tax PIN', number: empData['Tax PIN'] || '', isActive: !!empData['Tax PIN'] },
          { name: 'NITA', number: empData.NITA || '', isActive: !!empData.NITA },
          { name: 'HELB', number: empData.HELB || '', isActive: !!empData.HELB }
        ];

        setDropdownOptions(prev => ({
          ...prev,
          employmentTypes: employeeTypeOptions(values.employeeTypes),
          branches: optionsWithStarters(values.branches),
          jobLevels: optionsWithStarters(values.jobLevels, STARTER_DEPARTMENTS),
          jobGroup: optionsWithStarters(values.jobGroups),
          office: optionsWithStarters(values.towns),
          jobTitles: optionsWithStarters(values.jobTitles),
          supervisors: values.supervisors,
        }));

        // older records say "Mobile Money" or "MPESA": show (and save) the spelling payroll and payslips match
        setEmployee(empData.payment_method ? { ...empData, payment_method: paymentMethodOption(empData.payment_method) } : empData);

        setNextOfKin({ name: kin?.full_name ?? '', relationship: kin?.relationship ?? '', phone: kin?.phone_number ?? '' });

        // Set single emergency contact
        setEmergencyContact(
          contacts ? {
            name: contacts.full_name,
            relationship: contacts.relationship,
            phone: contacts.phone_number,
            email: contacts.email || ''
          } : { name: '', relationship: '', phone: '', email: '' }
        );

        setDependents(deps?.map(d => ({
          name: d.full_name,
          relationship: d.relationship,
          dateOfBirth: d.date_birth || undefined
        })) || [{ name: '', relationship: '' }]);

        setStatutoryDeductions(defaultDeductions);

        if (empData['Profile Image']) {
          setPreviewImage(empData['Profile Image']);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to fetch data');
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [id]);

  const validateField = (name: string, value: string | number | null | undefined) => {
    let error = '';

    if (typeof value === 'string' && !value.trim() && ['First Name', 'Last Name'].includes(name)) {
      error = 'This field is required';
    } else {
      switch (name) {
        case 'Mobile Number':
        case 'Work Mobile':
        case 'Personal Mobile':
        case 'Alternative Mobile Number':
          if (value && !isValidPhone(String(value))) {
            error = 'Invalid phone number format';
          }
          break;
        case 'Personal Email':
        case 'Work Email':
          if (value && !emailRegex.test(String(value))) {
            error = 'Invalid email format';
          }
          break;
        case 'ID Number':
          if (value && !idNumberRegex.test(String(value))) {
            error = 'Invalid ID number format';
          }
          break;
        case 'passport_number':
          if (value && !passportRegex.test(String(value))) {
            error = 'Invalid passport number format';
          }
          break;
        // case 'SHIF Number':
        //   if (value && !nhifRegex.test(String(value))) {
        //     error = 'Invalid SHIF Number (8-10 digits)';
        //   }
        //   break;
        // case 'NSSF Number':
        //   if (value && !nssfRegex.test(String(value))) {
        //     error = 'Invalid NSSF number (9 digits)';
        //   }
        //   break;
        // case 'Tax PIN':
        //   if (value && !kraPinRegex.test(String(value))) {
        //     error = 'Invalid KRA PIN format (e.g., A123456789Z)';
        //   }
        //   break;
        // case 'NITA':
        //   if (value && !nitaRegex.test(String(value))) {
        //     error = 'Invalid NITA number format';
        //   }
        //   break;
        // case 'HELB':
        //   if (value && !helbRegex.test(String(value))) {
        //     error = 'Invalid HELB number format';
        //   }
        //   break;
      }
    }

    setErrors(prev => ({ ...prev, [name]: error }));
    return !error;
  };

  const handleRemovePhoto = async () => {
    if (!(await confirmDialog({ title: 'Remove this photo?', message: 'The employee will be asked to upload a new one.', confirmLabel: 'Remove', tone: 'danger' }))) return;
    try {
      await removeEmployeePhoto(String(employee['Employee Number']));
      setPreviewImage(null);
      setEmployee(prev => ({ ...prev, 'Profile Image': null }));
      toast.success('Photo removed');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The photo was not removed');
    }
  };


  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setEmployee(prev => ({
      ...prev,
      [name]: value
    }));

    // Validate on change
    if (isEditMode) validateField(name, value);
  };

  const handleDateChange = (name: string, value: string) => {
    setEmployee(prev => ({
      ...prev,
      [name]: value || null
    }));
  };

  const handleEmergencyContactChange = (field: keyof EmergencyContact, value: string) => {
    setEmergencyContact(prev => ({
      ...prev,
      [field]: value
    }));

    // Validate on change
    if (isEditMode) {
      if (field === 'phone') {
        validateField('emergencyContactPhone', value);
      } else if (field === 'email' && value) {
        validateField('emergencyContactEmail', value);
      }
    }
  };

  const handleDependentChange = (index: number, field: keyof Dependent, value: string) => {
    const updatedDependents = [...dependents];
    updatedDependents[index] = {
      ...updatedDependents[index],
      [field]: value
    };
    setDependents(updatedDependents);
  };

  const handleStatutoryDeductionChange = (index: number, field: keyof StatutoryDeduction, value: string | boolean) => {
    const updatedDeductions = [...statutoryDeductions];
    updatedDeductions[index] = {
      ...updatedDeductions[index],
      [field]: value
    };
    setStatutoryDeductions(updatedDeductions);

    // Validate on change if it's the number field
    if (field === 'number' && updatedDeductions[index].isActive && isEditMode) {
      validateField(`deduction${updatedDeductions[index].name}`, String(value));
    }
  };

  const addDependent = () => {
    setDependents([...dependents, { name: '', relationship: '' }]);
  };

  const removeDependent = (index: number) => {
    if (dependents.length > 1) {
      const updatedDependents = [...dependents];
      updatedDependents.splice(index, 1);
      setDependents(updatedDependents);
    }
  };

  const validateForm = () => {
    if (!isEditMode) return true;

    let isValid = true;
    const newErrors: Record<string, string> = {};

    // Required fields validation
    if (!employee['First Name']) {
      newErrors['First Name'] = 'First Name is required';
      isValid = false;
    }
    if (!employee['Last Name']) {
      newErrors['Last Name'] = 'Last Name is required';
      isValid = false;
    }
    // mobile and personal email are the employee's to fill in (their profile asks for them): HR checks only what is
    // there, so someone bulk-added with a name and work email can still be corrected
    if (employee['Mobile Number'] && !isValidPhone(employee['Mobile Number'])) {
      newErrors['Mobile Number'] = 'Invalid phone number format';
      isValid = false;
    }
    if (employee['Personal Email'] && !emailRegex.test(employee['Personal Email'])) {
      newErrors['Personal Email'] = 'Invalid email format';
      isValid = false;
    }
    if (employee['Work Email'] && !emailRegex.test(employee['Work Email'])) {
      newErrors['Work Email'] = 'Invalid email format';
      isValid = false;
    }

    // Emergency contact validation
    if (emergencyContact.name && !emergencyContact.phone) {
      newErrors['emergencyContactPhone'] = 'Emergency contact phone is required';
      isValid = false;
    } else if (emergencyContact.phone && !isValidPhone(emergencyContact.phone)) {
      newErrors['emergencyContactPhone'] = 'Invalid emergency contact phone format';
      isValid = false;
    }

    // Statutory deductions validation
    statutoryDeductions.forEach((deduction) => {
      if (deduction.isActive && !deduction.number) {
        newErrors[`deduction${deduction.name}`] = `${deduction.name} is required`;
        isValid = true;
      } else if (deduction.isActive && deduction.number) {
        switch (deduction.name) {
          case 'SHIF Number':
            if (!nhifRegex.test(deduction.number)) {
              newErrors[`deduction${deduction.name}`] = 'Invalid SHIF Number (8-10 digits)';
              isValid = true;
            }
            break;
          case 'NSSF Number':
          case 'Tax PIN': {
            // the format of the employee's country (FIG-905), as the database checks it
            const problem = payrollCountry === 'Kenya'
              ? (deduction.name === 'Tax PIN' ? !kraPinRegex.test(deduction.number) : !nssfRegex.test(deduction.number))
                ? deduction.name === 'Tax PIN' ? 'Invalid KRA PIN format (e.g., A123456789Z)' : 'Invalid NSSF number (9 digits)'
                : null
              : fieldProblem(deduction.name, deduction.number, {}, payrollCountry);
            if (problem) {
              newErrors[`deduction${deduction.name}`] = problem;
              isValid = true;
            }
            break;
          }
          case 'NITA':
            if (!nitaRegex.test(deduction.number)) {
              newErrors[`deduction${deduction.name}`] = 'Invalid NITA number format';
              isValid = true;
            }
            break;
          case 'HELB':
            if (!helbRegex.test(deduction.number)) {
              newErrors[`deduction${deduction.name}`] = 'Invalid HELB number format';
              isValid = true;
            }
            break;
        }
      }
    });

    setErrors(newErrors);
    if (!isValid) {
      // say what is wrong, and show the tab it is on: a required field on another tab used to make Save do nothing
      toast.error(summarizeErrors(newErrors));
      const firstKey = Object.keys(newErrors)[0] ?? '';
      if (/Mobile|Email|emergency/i.test(firstKey)) setActiveTab('contact');
      else if (/^deduction/.test(firstKey)) setActiveTab('financial');
      else if (/Name|ID Number|passport/i.test(firstKey)) setActiveTab('personal');
    }
    return isValid;
  };

  const handleSave = async () => {
    if (!validateForm()) {
      return;
    }

    try {
      setSaving(true);
      setError(null);

      // the photo is the employee's: saved unchanged (or removed above), never uploaded here
      const imageUrl = employee['Profile Image'] || null;

      // Update employee data
      const { data: savedRows, error: employeeError } = await supabase
        .from('employees')
        .update({
          ...employee,
          // clearing the termination date brings them back: a Terminated status left behind would keep the sign-in
          // check refusing them, and there is no Status field on this page to change it
          ...(!String(employee['Termination Date'] ?? '').trim() && ['terminated', 'inactive'].includes(String((employee as { Status?: string | null }).Status ?? '').toLowerCase())
            ? { Status: 'Active' }
            : {}),
          'Profile Image': imageUrl,
          'SHIF Number': statutoryDeductions.find(d => d.name === 'SHIF Number')?.number || null,
          'NSSF Number': statutoryDeductions.find(d => d.name === 'NSSF Number')?.number || null,
          'Tax PIN': statutoryDeductions.find(d => d.name === 'Tax PIN')?.number || null,
          'NITA': statutoryDeductions.find(d => d.name === 'NITA')?.number || null,
          'HELB': statutoryDeductions.find(d => d.name === 'HELB')?.number || null
        })
        .eq('"Employee Number"', id)
        .select('"Employee Number"');

      if (employeeError) throw employeeError;
      requireUpdatedRows(savedRows, NOT_SAVED_NO_ACCESS);
      await ensureBranchListed(employee.Branch, employee.Town);

      // Update emergency contact (single contact using upsert)
      if (emergencyContact.name.trim()) {
        const { error: contactsError } = await supabase
          .from('emergency_contact')
          .upsert({
            "Employee Number": id,
            full_name: emergencyContact.name,
            relationship: emergencyContact.relationship,
            phone_number: emergencyContact.phone,
            email: emergencyContact.email || null
          }, {
            // emergency_contact is unique per tenant (FIG-515); tenant_id is stamped by the column default
            onConflict: 'tenant_id,Employee Number'
          });

        if (contactsError) throw contactsError;
      } else {
        // If no emergency contact provided, delete existing one
        const { error: deleteContactsError } = await supabase
          .from('emergency_contact')
          .delete()
          .eq('Employee Number', id);

        if (deleteContactsError) throw deleteContactsError;
      }

      // next of kin: saved when named, never removed here (the employee's own entry may hold more than this form shows)
      if (nextOfKin.name.trim()) {
        const { error: kinError } = await supabase
          .from('next_of_kin')
          .upsert({
            "Employee Number": id,
            full_name: nextOfKin.name.trim(),
            relationship: nextOfKin.relationship.trim(),
            phone_number: nextOfKin.phone.trim()
          }, { onConflict: 'tenant_id,Employee Number' });

        if (kinError) throw kinError;
      }

      // Update dependents
      // First delete all existing dependents
      const { error: deleteDependentsError } = await supabase
        .from('dependents')
        .delete()
        .eq('Employee Number', id);

      if (deleteDependentsError) throw deleteDependentsError;

      // Then insert updated dependents if they exist
      const validDependents = dependents.filter(dependent => dependent.name.trim());
      if (validDependents.length > 0) {
        const dependentsToInsert = validDependents.map(dependent => ({
          "Employee Number": id,
          full_name: dependent.name,
          relationship: dependent.relationship,
          date_birth: dependent.dateOfBirth || null
        }));

        const { error: dependentsError } = await supabase
          .from('dependents')
          .insert(dependentsToInsert);

        if (dependentsError) throw dependentsError;
      }

      setIsEditMode(false);
      navigate(`/employees`, { state: { success: true } });
    } catch (err) {
      // a message over the form: the page used to be replaced by an error screen, losing what was typed
      toast.error(describeSaveError(err, 'Failed to update employee'));
    } finally {
      setSaving(false);
    }
  };

  const handleEditToggle = () => {
    if (isEditMode) {
      // If canceling edit mode, reset form to original values
      // This would require storing original data or refetching
      // For simplicity, we'll just toggle the mode
      setIsEditMode(false);
      setErrors({});
    } else {
      setIsEditMode(true);
    }
  };

  if (loading) {
    return (
      <LoaderBlock label="Loading the employee" />
    );
  }

  if (error) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="p-6 max-w-6xl mx-auto flex justify-center items-center min-h-[60vh] text-xs"
      >
        <div className="bg-white rounded-xl shadow-lg p-8 max-w-md w-full text-center border border-red-100">
          <div className="bg-red-100 w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4">
            <X className="w-8 h-8 text-red-600" />
          </div>
          <h2 className="text-xl font-bold text-gray-800 mb-2">Error Loading Employee</h2>
          <p className="text-gray-600 mb-6">{error}</p>
          <GlowButton
            onClick={() => navigate('/employees')}
            icon={ArrowLeft}
            className="w-full max-w-xs mx-auto text-xs"
          >
            Back to Employee List
          </GlowButton>
        </div>
      </motion.div>
    );
  }

  if (!employee || !employee['Employee Number']) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="p-6 max-w-6xl mx-auto flex justify-center items-center min-h-[60vh] text-xs"
      >
        <div className="bg-white rounded-xl shadow-lg p-8 max-w-md w-full text-center border border-yellow-100">
          <div className="bg-yellow-100 w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4">
            <X className="w-8 h-8 text-yellow-600" />
          </div>
          <h2 className="text-xl font-bold text-gray-800 mb-2">Employee Not Found</h2>
          <p className="text-gray-600 mb-6">The requested employee could not be found.</p>
          <GlowButton
            onClick={() => navigate('/employees')}
            icon={ArrowLeft}
            className="w-full max-w-xs mx-auto text-xs"
          >
            Back to Employee List
          </GlowButton>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="p-4 md:p-6 max-w-6xl mx-auto text-xs"
    >
      <div className="flex items-center justify-between mb-6">
        <button
          onClick={() => navigate(`/employees`)}
          className="flex items-center text-gray-600 hover:text-gray-900 transition-colors group text-xs"
        >
          <div className="p-1 rounded-full group-hover:bg-gray-100 transition-colors">
            <ArrowLeft className="w-5 h-5" />
          </div>
          <span className="ml-2 font-medium hidden sm:inline">Back to View</span>
        </button>

        <div className="flex space-x-2">
          {isEditMode ? (
            <>
              <GlowButton
                onClick={handleEditToggle}
                variant="secondary"
                className="mr-2"
                disabled={saving}
              >
                Cancel
              </GlowButton>
              <GlowButton
                onClick={handleSave}
                icon={Save}
                loading={saving}
                className="bg-green-tint hover:bg-green-tint/70 text-black"
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </GlowButton>
            </>
          ) : (
            <>
              <ModuleGate anyOf={[STAFF_ID_CARDS_MODULE]}>
                <GlowButton
                  onClick={() => setShowIdCard(true)}
                  icon={IdCard}
                  variant="secondary"
                  className="mr-2 text-gray-800 border-gray-300"
                >
                  View / print ID card
                </GlowButton>
              </ModuleGate>
              <ModuleGate anyOf={['hr-admin']}>
                <GlowButton
                  onClick={() => setDeleting(true)}
                  icon={Trash2}
                  variant="secondary"
                  className="mr-2 hover:bg-red-50 text-red-700 border-red-200 hover:border-red-300"
                >
                  Delete
                </GlowButton>
              </ModuleGate>
              <ModuleGate anyOf={['employee-edit']}>
                <GlowButton
                  onClick={handleEditToggle}
                  icon={PencilLine}
                  className="bg-brand hover:bg-brand-dark text-white"
                >
                  Edit Employee
                </GlowButton>
              </ModuleGate>
            </>
          )}
          {showIdCard && employee.id && (
            <StaffIdCardDialog employeeId={String(employee.id)} open onClose={() => setShowIdCard(false)} />
          )}
          {deleting && employee.id && (
            <DeleteEmployeeModal employeeId={String(employee.id)} isAdmin={mayRemoveLogin} onClose={() => setDeleting(false)} />
          )}
        </div>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-300 overflow-hidden">
        {/* Header */}
        <div className="bg-brand p-6 md:p-8 border-b border-gray-300">
          <div className="flex flex-col md:flex-row md:items-start justify-between">
            <div className="flex items-start space-x-4">
              <div className="relative">
                {(
                  <div className="bg-white w-16 h-16 rounded-full flex items-center justify-center text-xl font-bold text-black relative">
                    {previewImage ? (
                      <img
                        src={previewImage}
                        alt="Profile"
                        className="absolute inset-0 w-16 h-16 rounded-full object-cover"
                      />
                    ) : (
                      <>
                        {employee['First Name']?.[0]}
                        {employee['Last Name']?.[0]}
                      </>
                    )}
                  </div>
                )}
              </div>

              <div>
                <h1 className="text-xl md:text-2xl font-bold text-white">
                  {isEditMode ? 'Edit' : 'View'}: {employee['First Name']} {employee['Last Name']}
                </h1>
                <p className="text-white mt-1">
                  <span className="font-medium">Employee ID:</span> {employee['Employee Number']}
                </p>
              </div>
            </div>
            <div className={`px-3 py-1 rounded-full text-xs font-medium mt-4 md:mt-0 ${employee['Termination Date']
              ? 'bg-red-100 text-red-800 border border-red-200'
              : 'bg-green-100 text-green-800 border border-green-200'
              }`}>
              {employee['Termination Date'] ? 'Inactive' : 'Active'}
            </div>
          </div>
        </div>

        {/* Tabs Navigation */}
        <div className="border-b border-gray-200">
          <nav className="flex overflow-x-auto">
            <button
              onClick={() => setActiveTab('personal')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'personal' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <User className="w-4 h-4 mr-2" />
              Personal
            </button>
            <button
              onClick={() => setActiveTab('employment')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'employment' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <Briefcase className="w-4 h-4 mr-2" />
              Employment
            </button>
            <button
              onClick={() => setActiveTab('contact')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'contact' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <Phone className="w-4 h-4 mr-2" />
              Contact
            </button>
            <button
              onClick={() => setActiveTab('financial')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'financial' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <CreditCard className="w-4 h-4 mr-2" />
              Financial
            </button>
            <button
              onClick={() => setActiveTab('emergency')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'emergency' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <AlertCircle className="w-4 h-4 mr-2" />
              Emergency
            </button>
            <button
              onClick={() => setActiveTab('dependents')}
              className={`px-6 py-3 font-medium text-xs flex items-center ${activeTab === 'dependents' ? 'text-brand border-b-2 border-brand' : 'text-gray-500 hover:text-gray-700'}`}
            >
              <Users className="w-4 h-4 mr-2" />
              Dependents
            </button>
          </nav>
        </div>

        {/* Main Content */}
        <div className="p-6 md:p-8">
          {/* Personal Information Tab */}
          {activeTab === 'personal' && (
            <div className="space-y-8">
              {/* Photo: only the employee uploads it (staff portal); HR may remove an unsuitable one */}
              {isEditMode && (
                <div>
                  <SectionHeader
                    title="Photo"
                    icon={User}
                  />
                  <div className="mt-4 flex flex-col sm:flex-row items-start gap-6">
                    {previewImage ? (
                      <img src={previewImage} alt="Profile" className="w-32 h-32 rounded-xl object-cover border-2 border-gray-200" />
                    ) : (
                      <div className="w-32 h-32 rounded-xl bg-gray-100 flex items-center justify-center text-xl font-bold text-gray-400">
                        {employee['First Name']?.[0]}{employee['Last Name']?.[0]}
                      </div>
                    )}
                    <div className="text-xs text-gray-500 max-w-sm space-y-3">
                      <p>The employee uploads their own photo in the staff portal. You can remove one that is unsuitable; they will be asked for a new one.</p>
                      {previewImage && (
                        <button
                          type="button"
                          onClick={handleRemovePhoto}
                          className="flex items-center justify-center px-4 py-2 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors shadow-sm text-xs text-gray-700"
                        >
                          <X className="w-4 h-4 mr-2" />
                          Remove photo
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Personal Information Sections */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <SectionHeader
                    title="Personal Information"
                    icon={User}
                  />
                  {fromMinistry && (
                    <p className="mt-2 text-xs text-gray-600" data-testid="from-ministry">
                      From Ministry: the name, job title{fromMinistry.countryShared ? ' and country' : ''} are managed in
                      Figbloom Ministry and can't be changed here.
                      {!fromMinistry.countryShared && ' Country: not shared by Ministry, enter it here.'}
                    </p>
                  )}
                  <div className="grid grid-cols-1 gap-6 mt-4">
                    <FormField
                      label="First Name"
                      name="First Name"
                      value={employee['First Name'] || ''}
                      onChange={handleInputChange}
                      error={errors['First Name']}
                      required={isEditMode}
                      disabled={!isEditMode || !!fromMinistry}
                    />
                    <FormField
                      label="Middle Name"
                      name="Middle Name"
                      value={employee['Middle Name'] || ''}
                      onChange={handleInputChange}
                      disabled={!isEditMode || !!fromMinistry}
                    />
                    <FormField
                      label="Last Name"
                      name="Last Name"
                      value={employee['Last Name'] || ''}
                      onChange={handleInputChange}
                      error={errors['Last Name']}
                      required={isEditMode}
                      disabled={!isEditMode || !!fromMinistry}
                    />
                    <FormField
                      label="Date of Birth"
                      name="Date of Birth"
                      type="date"
                      value={employee['Date of Birth'] || ''}
                      onChange={(e) => handleDateChange('Date of Birth', e.target.value)}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Gender"
                      name="Gender"
                      type={isEditMode ? "select" : "text"}
                      value={employee.Gender || ''}
                      onChange={handleInputChange}
                      options={dropdownOptions.genders}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="National ID"
                      name="ID Number"
                      type="text"
                      value={employee['ID Number'] ? String(employee['ID Number']) : ''}
                      onChange={(e) => {
                        // text: passport, alien and refugee numbers have letters
                        const value = e.target.value.trim() || null;
                        setEmployee(prev => ({
                          ...prev,
                          "ID Number": value
                        }));
                      }}
                      error={errors['ID Number']}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Passport Number"
                      name="passport_number"
                      value={employee.passport_number || ''}
                      onChange={handleInputChange}
                      error={errors['passport_number']}
                      disabled={!isEditMode}
                    />
                  </div>
                </div>
                <div>
                  <SectionHeader
                    title="Additional Details"
                    icon={User}
                  />
                  <div className="grid grid-cols-1 gap-6 mt-4">
                    <FormField
                      label="Marital Status"
                      name="Marital Status"
                      type={isEditMode ? "select" : "text"}
                      value={employee['Marital Status'] || ''}
                      onChange={handleInputChange}
                      options={['Single', 'Married', 'Divorced', 'Widowed']}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Blood Group"
                      name="blood_group"
                      type={isEditMode ? "select" : "text"}
                      value={employee.blood_group || ''}
                      onChange={handleInputChange}
                      options={['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Disability Status"
                      name="Disability Cert No"
                      type={isEditMode ? "select" : "text"}
                      value={employee['Disability Cert No'] || ''}
                      onChange={handleInputChange}
                      options={['None', 'Physical', 'Visual', 'Hearing', 'Other']}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Religion"
                      name="religion"
                      value={employee.religion || ''}
                      onChange={handleInputChange}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Nationality"
                      name="Country"
                      value={employee.Country || ''}
                      onChange={handleInputChange}
                      disabled={!isEditMode || !!fromMinistry?.countryShared}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Employment Information Tab */}
          {activeTab === 'employment' && (
            <div className="space-y-8">
              <div>
                <SectionHeader
                  title="Employment Information"
                  icon={Briefcase}
                />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-4">
                  <FormField
                    label="Employment type"
                    name="Employee Type"
                    type={isEditMode ? "select" : "text"}
                    value={employee['Employee Type'] || ''}
                    onChange={handleInputChange}
                    options={dropdownOptions.employmentTypes}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Employment Start Date"
                    name="Start Date"
                    type="date"
                    value={employee['Start Date'] || ''}
                    onChange={(e) => handleDateChange('Start Date', e.target.value)}
                    disabled={!isEditMode}
                  />
                  {employee['Termination Date'] && (
                    <FormField
                      label="Termination Date"
                      name="Termination Date"
                      type="date"
                      value={employee['Termination Date'] || ''}
                      onChange={(e) => handleDateChange('Termination Date', e.target.value)}
                      disabled={!isEditMode}
                    />
                  )}
                  <DepartmentPicker
                    value={employee.department_id}
                    fallbackLabel={employee['Job Level'] || undefined}
                    onChange={(d) => setEmployee(prev => ({ ...prev, department_id: d?.id ?? null, 'Job Level': d?.name ?? null }))}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Job Title"
                    name="Job Title"
                    type={isEditMode ? "select" : "text"}
                    creatable
                    value={employee['Job Title'] || ''}
                    onChange={handleInputChange}
                    options={activeTitleNames(jobTitles, employee['Job Title']) ?? dropdownOptions.jobTitles}
                    disabled={!isEditMode || !!fromMinistry}
                  />
                  {/* chosen under Salary Information when the company has job groups */}
                  <FormField
                    label="Job Group"
                    name="Job Group"
                    type={isEditMode && !jobGroups?.length ? "select" : "text"}
                    creatable
                    value={employee['Job Group'] || ''}
                    onChange={handleInputChange}
                    options={dropdownOptions.jobGroup}
                    disabled={!isEditMode || !!jobGroups?.length}
                  />
                  {/* an office in a country (FIG-905): holidays and the minimum wage follow it */}
                  <BranchPicker
                    value={employee.branch_id}
                    onChange={(b) => setEmployee(prev => ({ ...prev, branch_id: b?.id ?? null, Branch: b?.name ?? null }))}
                    disabled={!isEditMode}
                  />
                  {/* where they may clock in from in the app (FIG-1200) */}
                  <WorkArrangementField
                    arrangement={employee.work_arrangement}
                    remoteDays={employee.remote_days}
                    onChange={(a, days) => setEmployee(prev => ({ ...prev, work_arrangement: a, remote_days: days }))}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Office Location"
                    name="Town"
                    type={isEditMode ? "select" : "text"}
                    creatable
                    value={employee.Town || ''}
                    onChange={handleInputChange}
                    options={dropdownOptions.office}
                    disabled={!isEditMode}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                <div>
                  <SectionHeader
                    title="Supervisor Information"
                    icon={User}
                  />
                  <div className="grid grid-cols-1 gap-6 mt-4">
                    <EmployeePicker
                      label="Reports to"
                      value={reportsToNumber}
                      fallbackLabel={employee['Manager'] || undefined}
                      // the database fills in Manager (the name) from reports_to_id
                      onChange={(m) => setEmployee(prev => ({ ...prev, reports_to_id: m?.id || null }))}
                      filter={(e) => e.id !== employee.id}
                      placeholder="Search for their manager..."
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Work Email"
                      name="Work Email"
                      type="email"
                      value={employee['Work Email'] || ''}
                      onChange={handleInputChange}
                      error={errors['Work Email']}
                      disabled={!isEditMode}
                    />
                  </div>
                  {hasPermission('invite-people') && !isEditMode && !!employee['Work Email'] && (
                    <div className="mt-6 flex flex-wrap items-end gap-3" aria-label="Invite to the app">
                      <CompanyRolePicker id="employee-invite-role" label="Invite them to the app as" value={inviteAs} onChange={setInviteAs} className="min-w-[220px]" />
                      <GlowButton onClick={invite} loading={inviting} variant="secondary">
                        Send invitation
                      </GlowButton>
                    </div>
                  )}
                </div>

                <div>
                  <SectionHeader
                    title="Leave Approvers"
                    icon={User}
                  />
                  <div className="grid grid-cols-1 gap-6 mt-4">
                    <FormField
                      label="Leave Approver"
                      name="Leave Approver"
                      type={isEditMode ? "select" : "text"}
                      value={employee["Leave Approver"] || ''}
                      onChange={handleInputChange}
                      options={dropdownOptions.supervisors}
                      disabled={!isEditMode}
                    />
                    <FormField
                      label="Alternate Leave Approver"
                      name="Alternate Approver"
                      type={isEditMode ? "select" : "text"}
                      value={employee['Alternate Approver'] || ''}
                      onChange={handleInputChange}
                      options={dropdownOptions.supervisors}
                      disabled={!isEditMode}
                    />
                  </div>
                </div>
              </div>

              <div>
                <SectionHeader
                  title="Contract Dates"
                  icon={Briefcase}
                />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-4">
                  <FormField
                    label="Probation Start Date"
                    name="Probation Start Date"
                    type="date"
                    value={employee['Probation Start Date'] || ''}
                    onChange={(e) => handleDateChange('Probation Start Date', e.target.value)}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Probation End Date"
                    name="Probation End Date"
                    type="date"
                    value={employee['Probation End Date'] || ''}
                    onChange={(e) => handleDateChange('Probation End Date', e.target.value)}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Contract Start Date"
                    name="Contract Start Date"
                    type="date"
                    value={employee['Contract Start Date'] || ''}
                    onChange={(e) => handleDateChange('Contract Start Date', e.target.value)}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Contract End Date"
                    name="Contract End Date"
                    type="date"
                    value={employee['Contract End Date'] || ''}
                    onChange={(e) => handleDateChange('Contract End Date', e.target.value)}
                    disabled={!isEditMode}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Contact Information Tab */}
          {activeTab === 'contact' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <SectionHeader
                  title="Contact Information"
                  icon={Phone}
                />
                <div className="grid grid-cols-1 gap-6 mt-4">
                  <FormField
                    label="Personal Email"
                    name="Personal Email"
                    type="email"
                    value={employee['Personal Email'] || ''}
                    onChange={handleInputChange}
                    error={errors['Personal Email']}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Primary Mobile Number"
                    name="Mobile Number"
                    type="tel"
                    value={employee['Mobile Number'] || ''}
                    onChange={handleInputChange}
                    error={errors['Mobile Number']}
                    disabled={!isEditMode}
                    placeholder="e.g., +254712345678"
                  />
                  <FormField
                    label="Work Mobile Number"
                    name="Work Mobile"
                    type="tel"
                    value={employee['Work Mobile'] || ''}
                    onChange={handleInputChange}
                    error={errors['Work Mobile']}
                    disabled={!isEditMode}
                    placeholder="Optional work mobile"
                  />
                  <FormField
                    label="Personal Mobile Number"
                    name="Personal Mobile"
                    type="tel"
                    value={employee['Personal Mobile'] || ''}
                    onChange={handleInputChange}
                    error={errors['Personal Mobile']}
                    disabled={!isEditMode}
                    placeholder="Optional personal mobile"
                  />
                  <FormField
                    label="Alternative Mobile Number"
                    name="Alternative Mobile Number"
                    type="tel"
                    value={employee['Alternative Mobile Number'] || ''}
                    onChange={handleInputChange}
                    error={errors['Alternative Mobile Number']}
                    placeholder="Optional alternative mobile"
                  />
                </div>
              </div>
              <div>
                <SectionHeader
                  title="Address Information"
                  icon={MapPin}
                />
                <div className="grid grid-cols-1 gap-6 mt-4">
                  <FormField
                    label="Physical Address"
                    name="Area"
                    value={employee.Area || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="City/Town"
                    name="City"
                    value={employee.City || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Postal Code"
                    name="Postal Code"
                    value={employee['Postal Code'] || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Country"
                    name="Country"
                    value={employee.Country || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Financial Information Tab */}
          {activeTab === 'financial' && (
            <div className="space-y-8">
              <div>
                <SectionHeader
                  title="Banking Information"
                  icon={CreditCard}
                />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-4">
                  <BankBranchFields
                    values={employee as Record<string, unknown>}
                    onChange={(changes) => setEmployee(prev => ({ ...prev, ...changes }))}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Account Number"
                    name="Account Number"
                    value={employee['Account Number'] || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Account Name"
                    name="account_number_name"
                    value={employee.account_number_name || ''}
                    onChange={handleInputChange}
                    disabled={!isEditMode}
                  />
                  <FormField
                    label="Payment Method"
                    name="payment_method"
                    type={isEditMode ? "select" : "text"}
                    value={employee['payment_method'] || ''}
                    onChange={handleInputChange}
                    options={dropdownOptions.paymentMethods}
                    disabled={!isEditMode}
                  />
                </div>
              </div>

              {seesSalarySection && (
                <div>
                  <SectionHeader
                    title="Salary Information"
                    icon={CreditCard}
                  />
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mt-4">
                    {!!jobGroups?.length && (
                      <JobGroupPicker
                        groups={jobGroups}
                        values={employee as Record<string, unknown>}
                        onChange={(patch) => setEmployee(prev => ({ ...prev, ...patch }) as typeof prev)}
                        disabled={!isEditMode}
                      />
                    )}
                    {setsBasicSalary && (
                      <FormField
                        label={`Basic Salary (${payCurrency})`}
                        name="Basic Salary"
                        type="number"
                        value={employee['Basic Salary'] ? String(employee['Basic Salary']) : ''}
                        onChange={(e) => {
                          const numValue = e.target.value ? parseFloat(e.target.value) : null;
                          setEmployee(prev => ({
                            ...prev,
                            "Basic Salary": numValue
                          }));
                        }}
                        disabled={!isEditMode || lockedPayFields(jobGroups, employee as Record<string, unknown>).includes('Basic Salary')}
                      />
                    )}
                    <FormField
                      label="Currency"
                      name="Currency"
                      type={isEditMode ? "select" : "text"}
                      value={employee['Currency'] || 'KES'}
                      onChange={handleInputChange}
                      options={['KES', 'USD', 'EUR', 'GBP']}
                      disabled={!isEditMode}
                    />
                  </div>
                  <EmployerPayFields
                    values={employee as Record<string, unknown>}
                    onChange={(field, value) => setEmployee(prev => ({ ...prev, [field]: value }))}
                    disabled={!isEditMode}
                    locked={lockedPayFields(jobGroups, employee as Record<string, unknown>)}
                    currency={payCurrency}
                    country={payrollCountry}
                  />
                </div>
              )}

              <div>
                <SectionHeader
                  title="Statutory Deductions"
                  icon={CreditCard}
                />
                <div className="grid grid-cols-1 gap-6 mt-4">
                  {statutoryDeductions.map((deduction, index) => (
                    <div key={index} className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <div className="flex items-center">
                        {isEditMode ? (
                          <button
                            type="button"
                            className={`w-6 h-6 rounded flex items-center justify-center border ${deduction.isActive ? 'bg-brand border-brand' : 'border-gray-300'}`}
                            onClick={() => handleStatutoryDeductionChange(index, 'isActive', !deduction.isActive)}
                          >
                            {deduction.isActive && <Check className="w-4 h-4 text-white" />}
                          </button>
                        ) : (
                          <div className={`w-6 h-6 rounded flex items-center justify-center border ${deduction.isActive ? 'bg-green-tint border-brand/40' : 'border-gray-200 bg-gray-50'}`}>
                            {deduction.isActive && <Check className="w-4 h-4 text-brand" />}
                          </div>
                        )}
                        <span className="ml-2 font-medium min-w-[100px]">{numberLabel(deduction.name)}</span>
                      </div>
                      {deduction.isActive && (
                        <div className="flex-1">
                          {isEditMode ? (
                            <input
                              type="text"
                              value={deduction.number}
                              onChange={(e) => handleStatutoryDeductionChange(index, 'number', e.target.value)}
                              className={`w-full h-11 bg-gray-50 border-gray-300 border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                              placeholder={deduction.name === 'Tax PIN' ? taxNumberPlaceholder(payrollCountry) : `Enter ${deduction.name}`}
                              disabled={!isEditMode}
                              onBlur={() => validateField(`deduction${deduction.name}`, deduction.number)}
                            />
                          ) : (
                            <div className="w-full h-11 bg-gray-100 border-gray-200 border rounded-lg px-4 py-2 text-gray-900">
                              {deduction.number}
                            </div>
                          )}
                          {errors[`deduction${deduction.name}`] && (
                            <p className="mt-1 text-xs text-red-500">{errors[`deduction${deduction.name}`]}</p>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {inTanzania && (
                <div data-testid="tanzania-payroll">
                  <SectionHeader title="Tanzania payroll" icon={CreditCard} />
                  <div className="grid grid-cols-1 gap-4 mt-4">
                    <p className="text-xs text-muted-foreground">The TRA TIN and NSSF Tanzania number go in Tax PIN and NSSF Number above.</p>
                    <label className="flex items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={employee.heslb_borrower === true}
                        disabled={!isEditMode}
                        onChange={(e) => setEmployee((prev) => ({ ...prev, heslb_borrower: e.target.checked }))}
                      />
                      Repays a HESLB student loan (15% of basic salary each month, after tax)
                    </label>
                    {employee.heslb_borrower === true && (
                      <FormField
                        label="HESLB Form Four index number"
                        name="heslb_index_number"
                        value={employee.heslb_index_number || ''}
                        onChange={handleInputChange}
                        disabled={!isEditMode}
                      />
                    )}
                    <label className="flex items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={employee.secondary_employment === true}
                        disabled={!isEditMode}
                        onChange={(e) => setEmployee((prev) => ({ ...prev, secondary_employment: e.target.checked }))}
                      />
                      This is not their main job (secondary employment: PAYE at a flat 30%)
                    </label>
                    <label className="flex items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={/^non/i.test(String(employee.kra_residency ?? ''))}
                        disabled={!isEditMode}
                        onChange={(e) => setEmployee((prev) => ({ ...prev, kra_residency: e.target.checked ? 'Non-Resident' : 'Resident' }))}
                      />
                      Not resident in Tanzania for tax (PAYE at a flat 15% of gross)
                    </label>
                    <p className="text-xs text-muted-foreground">NHIF, where the employee has it, is added as a voluntary deduction.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Emergency Contact Tab */}
          {activeTab === 'emergency' && (
            <div>
              <SectionHeader
                title="Emergency Contact"
                icon={AlertCircle}
              />
              <p className="text-gray-600 mb-6">Primary emergency contact for this employee</p>

              <div className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Full Name</label>
                    <input
                      type="text"
                      value={emergencyContact.name}
                      onChange={(e) => handleEmergencyContactChange('name', e.target.value)}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Full Name"
                      disabled={!isEditMode}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Relationship</label>
                    <input
                      type="text"
                      value={emergencyContact.relationship}
                      onChange={(e) => handleEmergencyContactChange('relationship', e.target.value)}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Relationship"
                      disabled={!isEditMode}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Phone Number</label>
                    <input
                      type="tel"
                      value={emergencyContact.phone}
                      onChange={(e) => handleEmergencyContactChange('phone', e.target.value)}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Phone Number"
                      disabled={!isEditMode}
                      onBlur={() => validateField('emergencyContactPhone', emergencyContact.phone)}
                    />
                    {errors['emergencyContactPhone'] && (
                      <p className="mt-1 text-xs text-red-500">{errors['emergencyContactPhone']}</p>
                    )}
                  </div>
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Email (Optional)</label>
                    <input
                      type="email"
                      value={emergencyContact.email || ''}
                      onChange={(e) => handleEmergencyContactChange('email', e.target.value)}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Email"
                      disabled={!isEditMode}
                      onBlur={() => {
                        if (emergencyContact.email) {
                          validateField('emergencyContactEmail', emergencyContact.email);
                        }
                      }}
                    />
                    {errors['emergencyContactEmail'] && (
                      <p className="mt-1 text-xs text-red-500">{errors['emergencyContactEmail']}</p>
                    )}
                  </div>
                </div>
              </div>

              <div className="mt-8">
                <SectionHeader
                  title="Next of Kin"
                  icon={Users}
                />
              </div>
              <p className="text-gray-600 mb-6">Needed to approve onboarding in most companies</p>

              <div className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Full Name</label>
                    <input
                      type="text"
                      aria-label="Next of kin full name"
                      value={nextOfKin.name}
                      onChange={(e) => setNextOfKin(prev => ({ ...prev, name: e.target.value }))}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Full Name"
                      disabled={!isEditMode}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Relationship</label>
                    <input
                      type="text"
                      aria-label="Next of kin relationship"
                      value={nextOfKin.relationship}
                      onChange={(e) => setNextOfKin(prev => ({ ...prev, relationship: e.target.value }))}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Relationship"
                      disabled={!isEditMode}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-gray-700 mb-1">Phone Number</label>
                    <input
                      type="tel"
                      aria-label="Next of kin phone number"
                      value={nextOfKin.phone}
                      onChange={(e) => setNextOfKin(prev => ({ ...prev, phone: e.target.value }))}
                      className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                      placeholder="Phone Number"
                      disabled={!isEditMode}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Dependents Tab */}
          {activeTab === 'dependents' && (
            <div>
              <SectionHeader
                title="Dependents"
                icon={Users}
              />
              <p className="text-gray-600 mb-6">List of dependents for this employee (spouse, children, etc.)</p>

              <div className="space-y-6">
                {dependents.map((dependent, index) => (
                  <div key={index} className="bg-gray-50 p-4 rounded-lg border border-gray-200">
                    <div className="flex justify-between items-center mb-4">
                      <h3 className="font-medium text-gray-700">Dependent #{index + 1}</h3>
                      {isEditMode && dependents.length > 1 && (
                        <button
                          onClick={() => removeDependent(index)}
                          className="text-red-500 hover:text-red-700 transition-colors"
                        >
                          <X className="w-5 h-5" />
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block font-medium text-gray-700 mb-1">Full Name</label>
                        <input
                          type="text"
                          value={dependent.name}
                          onChange={(e) => handleDependentChange(index, 'name', e.target.value)}
                          className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                          placeholder="Full Name"
                          disabled={!isEditMode}
                        />
                      </div>
                      <div>
                        <label className="block font-medium text-gray-700 mb-1">Relationship</label>
                        <input
                          type="text"
                          value={dependent.relationship}
                          onChange={(e) => handleDependentChange(index, 'relationship', e.target.value)}
                          className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                          placeholder="Relationship"
                          disabled={!isEditMode}
                        />
                      </div>
                      <div>
                        <label className="block font-medium text-gray-700 mb-1">Date of Birth (Optional)</label>
                        <input
                          type="date"
                          value={dependent.dateOfBirth || ''}
                          onChange={(e) => handleDependentChange(index, 'dateOfBirth', e.target.value)}
                          className={`w-full h-11 ${isEditMode ? 'bg-white border-gray-300' : 'bg-gray-100 border-gray-200'} border rounded-lg px-4 py-2 text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-brand focus:border-brand transition-all duration-200 shadow-sm`}
                          disabled={!isEditMode}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {isEditMode && (
                <button
                  onClick={addDependent}
                  className="mt-4 flex items-center text-brand hover:text-brand-dark transition-colors"
                >
                  <Plus className="w-4 h-4 mr-1" />
                  Add Another Dependent
                </button>
              )}
            </div>
          )}

          {Object.keys(errors).length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mt-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-600"
            >
              <h3 className="font-medium mb-2">Please fix the following errors:</h3>
              <ul className="list-disc pl-5 space-y-1">
                {Object.entries(errors).map(([field, errorMsg]) => (
                  <li key={field}>{errorMsg}</li>
                ))}
              </ul>
            </motion.div>
          )}
        </div>

        {/* Footer Actions */}
        {isEditMode && (
          <div className="p-6 border-t border-gray-300 bg-gray-50">
            <div className="flex justify-end space-x-3">
              <GlowButton
                onClick={handleEditToggle}
                variant="secondary"
                disabled={saving}
              >
                Cancel
              </GlowButton>
              <GlowButton
                onClick={handleSave}
                icon={Save}
                loading={saving}
                className="bg-brand hover:bg-brand-dark text-white"
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </GlowButton>
            </div>
          </div>
        )}
      </div>
    </motion.div>
  );
};

// Reusable Section Header Component
const SectionHeader = ({ title, icon: Icon }: {
  title: string;
  icon: React.ComponentType<{ className?: string }>;
}) => (
  <div className="flex items-center mb-2">
    <div className="p-1.5 mr-2 rounded-full bg-gray-100">
      <Icon className="w-5 h-5 text-gray-500" />
    </div>
    <h2 className="text-lg font-semibold text-gray-800">{title}</h2>
  </div>
);

// Reusable Form Field Component
const FormField = ({
  label,
  value,
  onChange,
  name,
  type = 'text',
  required = false,
  options = [],
  disabled = false,
  error = '',
  placeholder = '',
  creatable = false,
}: {
  label: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
  name?: string;
  type?: string;
  required?: boolean;
  options?: string[];
  disabled?: boolean;
  error?: string;
  placeholder?: string;
  /** the list can be added to by typing a new value */
  creatable?: boolean;
}) => (
  <div className="space-y-1">
    <label className="block font-medium text-gray-700">
      {label}
      {required && <span className="text-red-500 ml-1">*</span>}
    </label>
    {type === 'select' ? (
      <SearchableDropdown
        options={options}
        value={value}
        onChange={(val) => {
          // Create a synthetic event or just call onChange with the expected structure
          // the dropdown's "nothing chosen" is "all"; an employee field left empty is saved as ""
          onChange({ target: { name, value: val === 'all' ? '' : val } } as any);
        }}
        allowCreate={creatable}
        placeholder={`Select ${label}`}
        disabled={disabled}
        className={error ? 'border-red-300' : ''}
      />
    ) : (
      <input
        type={type}
        name={name}
        value={value}
        onChange={onChange}
        required={required}
        disabled={disabled}
        placeholder={placeholder}
        className={`w-full h-10 bg-gray-50 border ${error ? 'border-red-300' : 'border-gray-200'} rounded-lg px-4 py-2 text-gray-900 focus:outline-none focus:ring-2 focus:ring-brand/20 focus:border-brand transition-all duration-200 ${disabled ? 'opacity-70 cursor-not-allowed bg-gray-100' : ''}`}
      />
    )}
    {error && (
      <p className="mt-1 text-xs text-red-500">{error}</p>
    )}
  </div>
);

export default EditEmployeePage;