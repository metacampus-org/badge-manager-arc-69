"use client"

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/hooks/use-toast'
import { Hash, Download, Share2, Award, BookOpen, TrendingUp, Calendar, GraduationCap, CheckCircle, Wallet, Copy, Eye, Share, Shield } from 'lucide-react'
import { WalletButton } from '@/components/wallet-button'
import { useWallet } from '@/contexts/wallet-context'
import { badgeService } from '@/lib/badge-service'
import { transcriptService, type TranscriptVerificationResult } from "@/lib/transcript-service"
import { getConfiguredNetwork } from "@/lib/algorand-network"
import {
  STUDENT_STAGE_LABEL,
  canFileStudentRequest,
  loadStudentBadgeRequests,
  fileStudentBadgeRequest,
  optInHint,
  mcWalletProofToken,
  MC_WALLET_SIGN_IN_MESSAGE,
  type StudentRequestsView,
} from "@/lib/student-request-client"

export default function StudentPortalPage() {
  const [studentHash, setStudentHash] = useState("")
  const [isLoading, setIsLoading] = useState(false)
  const [transcriptData, setTranscriptData] = useState<TranscriptVerificationResult | null>(null)
  const [studentProfile, setStudentProfile] = useState<any>(null)
  const [profileChecked, setProfileChecked] = useState(false)
  const [isRequestingBadge, setIsRequestingBadge] = useState(false)
  const [myRequests, setMyRequests] = useState<StudentRequestsView | null>(null)
  const [myRequestsError, setMyRequestsError] = useState("")
  const [requestCampusId, setRequestCampusId] = useState("")
  const [justFiled, setJustFiled] = useState(false)
  
  // Hash lookup states
  const [firstName, setFirstName] = useState("")
  const [lastName, setLastName] = useState("")
  const [dateOfBirth, setDateOfBirth] = useState("")
  const [isLookingUpHash, setIsLookingUpHash] = useState(false)
  const [foundHash, setFoundHash] = useState("")
  
  const { toast } = useToast()
  const { isConnected, accountAddress, walletProvider, sessionToken } = useWallet()

  const configuredNetwork = getConfiguredNetwork() || "testnet"
  const portalNetworkLabel =
    configuredNetwork === "localnet"
      ? "LocalNet"
      : configuredNetwork === "testnet"
        ? "TestNet"
        : configuredNetwork === "mainnet"
          ? "MainNet"
          : configuredNetwork

  const hasNetworkRecords = Boolean(
    studentProfile &&
      (studentProfile.registeredAt ||
        studentProfile.totalRequests > 0 ||
        studentProfile.approvedBadges > 0)
  )

  // Proof that this browser controls the connected wallet: the mC Wallet sign-in token only.
  const proofToken = mcWalletProofToken(walletProvider, sessionToken)
  const needsMcWalletSignIn = isConnected && !!accountAddress && !proofToken

  // Load student profile when wallet is connected
  useEffect(() => {
    if (isConnected && accountAddress) {
      loadStudentProfile()
      void loadMyRequests(accountAddress)
    } else {
      setStudentProfile(null)
      setProfileChecked(false)
      setMyRequests(null)
      setJustFiled(false)
    }
  }, [isConnected, accountAddress, proofToken])

  const loadStudentProfile = async () => {
    if (!accountAddress) return
    
    setProfileChecked(false)
    try {
      const profile = await badgeService.getStudentProfile(accountAddress)
      setStudentProfile(profile)
      
      if (profile) {
        setStudentHash(accountAddress) // Auto-populate with wallet address
        if (profile.registeredAt || profile.totalRequests > 0 || profile.approvedBadges > 0) {
          toast({
            title: "Welcome Back!",
            description: `Found ${profile.totalRequests} badge requests and ${profile.approvedBadges} approved badges.`,
          })
        }
      }
    } catch (error) {
      console.error("Error loading student profile:", error)
    } finally {
      setProfileChecked(true)
    }
  }

  const handleViewTranscript = async () => {
    if (!studentHash.trim()) {
      toast({
        title: "Student Hash Required",
        description: "Please enter your student hash to view your transcript.",
        variant: "destructive"
      })
      return
    }

    setIsLoading(true)
    try {
      const result = await transcriptService.verifyTranscript(studentHash)
      setTranscriptData(result)
      
      toast({
        title: result.isValid ? "Transcript Loaded" : "Transcript Not Found",
        description: result.isValid 
          ? "Your academic transcript has been successfully loaded." 
          : "Could not find a transcript for this hash.",
        variant: result.isValid ? "default" : "destructive"
      })

    } catch (error) {
      console.error("Error loading transcript:", error)
      toast({
        title: "Error Loading Transcript",
        description: "Failed to load your transcript. Please try again.",
        variant: "destructive"
      })
      setTranscriptData(null)
    } finally {
      setIsLoading(false)
    }
  }

  const handleCopyHash = async () => {
    if (studentHash.trim()) {
      try {
        await navigator.clipboard.writeText(studentHash)
        toast({
          title: "Hash Copied!",
          description: "Student hash copied to clipboard",
        })
      } catch (error) {
        toast({
          title: "Copy Failed",
          description: "Could not copy hash to clipboard",
          variant: "destructive",
        })
      }
    }
  }

  const handleFindMyHash = async () => {
    if (!firstName.trim() || !lastName.trim() || !dateOfBirth.trim()) {
      toast({
        title: "Missing Information",
        description: "Please fill in all fields to find your student hash",
        variant: "destructive",
      })
      return
    }

    setIsLookingUpHash(true)
    try {
      const hash = await badgeService.findStudentHash(firstName, lastName, dateOfBirth)
      if (hash) {
        setFoundHash(hash)
        setStudentHash(hash) // Auto-populate the transcript lookup field
        toast({
          title: "Student Hash Found!",
          description: "Your student hash has been found and auto-filled in the transcript and badge request forms below",
        })
      } else {
        toast({
          title: "Student Not Found",
          description: "No student record found with the provided information. Please check your details or contact the university.",
          variant: "destructive",
        })
      }
    } catch (error) {
      toast({
        title: "Lookup Failed",
        description: "Failed to search for student hash. Please try again.",
        variant: "destructive",
      })
    } finally {
      setIsLookingUpHash(false)
    }
  }

  const handleCopyFoundHash = async () => {
    if (foundHash) {
      try {
        await navigator.clipboard.writeText(foundHash)
        toast({
          title: "Hash Copied!",
          description: "Your student hash has been copied to clipboard",
        })
      } catch (error) {
        toast({
          title: "Copy Failed",
          description: "Could not copy hash to clipboard",
          variant: "destructive",
        })
      }
    }
  }

  const handleShareTranscript = () => {
    if (!transcriptData) return

    const shareData = {
      studentHash: studentHash,
      verificationUrl: `${window.location.origin}/verify?hash=${studentHash}`,
      verificationInstructions: "Use this hash to verify the student's transcript at the verification portal."
    }

    const shareText = `Student Verification Hash: ${studentHash}\n\nVerification URL: ${shareData.verificationUrl}\n\n${shareData.verificationInstructions}`
    
    if (navigator.share) {
      navigator.share({
        title: 'Student Transcript Verification',
        text: shareText,
      })
    } else {
      navigator.clipboard.writeText(shareText)
      toast({
        title: "Verification Info Copied",
        description: "Verification details have been copied to clipboard.",
      })
    }
  }

  const loadMyRequests = async (wallet: string) => {
    if (!proofToken) {
      setMyRequests(null)
      setMyRequestsError(MC_WALLET_SIGN_IN_MESSAGE)
      return
    }
    try {
      setMyRequests(await loadStudentBadgeRequests(wallet, proofToken))
      setMyRequestsError("")
    } catch (error) {
      setMyRequestsError(error instanceof Error ? error.message : "Could not load your badge requests.")
    }
  }

  const handleRequestBadge = async () => {
    if (!isConnected || !accountAddress) {
      toast({
        title: "Wallet Required",
        description: "Please connect your wallet to request a badge.",
        variant: "destructive"
      })
      return
    }

    if (!proofToken) {
      toast({
        title: "mC Wallet sign-in required",
        description: MC_WALLET_SIGN_IN_MESSAGE,
        variant: "destructive"
      })
      return
    }

    setIsRequestingBadge(true)
    try {
      const campusId = requestCampusId ? Number(requestCampusId) : undefined
      await fileStudentBadgeRequest(accountAddress, proofToken, campusId)
      setJustFiled(true)
      toast({
        title: "Request filed",
        description: "Your badge request was filed. It is pending campus verification of your identity and wallet.",
      })
      await loadMyRequests(accountAddress)
    } catch (error) {
      toast({
        title: "Request Failed",
        description: error instanceof Error ? error.message : "Failed to submit your badge request. Please try again.",
        variant: "destructive"
      })
    } finally {
      setIsRequestingBadge(false)
    }
  }

  const handleDownloadTranscript = () => {
    if (!transcriptData) return

    const transcriptExport = {
      studentHash: studentHash,
      verificationTimestamp: transcriptData.lastVerified,
      summary: {
        gpa: transcriptData.gpa,
        totalCredits: transcriptData.totalCredits,
        coursesCompleted: transcriptData.courses.length
      },
      courses: transcriptData.courses,
      verification: {
        isValid: transcriptData.isValid,
        institutionVerified: transcriptData.institutionVerified,
        transcriptHash: transcriptData.transcriptHash
      }
    }

    const dataStr = JSON.stringify(transcriptExport, null, 2)
    const dataUri = 'data:application/json;charset=utf-8,'+ encodeURIComponent(dataStr)
    
    const exportFileDefaultName = `my_transcript_${new Date().toISOString().split('T')[0]}.json`
    
    const linkElement = document.createElement('a')
    linkElement.setAttribute('href', dataUri)
    linkElement.setAttribute('download', exportFileDefaultName)
    linkElement.click()

    toast({
      title: "Transcript Downloaded",
      description: "Your academic transcript has been downloaded.",
    })
  }

  const getGradeColor = (grade: string) => {
    if (grade.startsWith('A')) return 'bg-green-100 text-green-800'
    if (grade.startsWith('B')) return 'bg-blue-100 text-blue-800'
    if (grade.startsWith('C')) return 'bg-sky-100 text-sky-800'
    if (grade.startsWith('D')) return 'bg-slate-200 text-slate-800'
    return 'bg-red-100 text-red-800'
  }

  const calculateGradeDistribution = () => {
    if (!transcriptData || !transcriptData.courses || !Array.isArray(transcriptData.courses) || transcriptData.courses.length === 0) return {}
    
    const distribution: { [key: string]: number } = {}
    transcriptData.courses.forEach(course => {
      if (course && course.grade) {
        const gradeCategory = course.grade.charAt(0)
        distribution[gradeCategory] = (distribution[gradeCategory] || 0) + 1
      }
    })
    
    return distribution
  }

  const gradeDistribution = calculateGradeDistribution()

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8">
          <h2 className="text-3xl font-bold text-foreground">Student Dashboard</h2>
        </div>

        {/* Signed-in identity (the layout shows the mC Wallet sign-in screen when signed out) */}
        {isConnected && accountAddress && (
          <Card className="border-primary/30 bg-card mb-8" data-testid="student-signed-in">
            <CardHeader>
              <CardTitle className="flex items-center space-x-2 text-primary">
                <Shield className="h-5 w-5" />
                <span>{walletProvider === "pera" ? "Signed in with Pera Wallet" : "Signed in with mC Wallet"}</span>
              </CardTitle>
              <CardDescription>
                {walletProvider === "pera"
                  ? "Pera is kept for admin transaction signing. Students should use mC Wallet."
                  : "Verified with a Falcon-1024 (post-quantum) signature from your iPhone."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <code className="rounded-lg bg-muted px-3 py-2 font-mono text-xs break-all">{accountAddress}</code>
                <WalletButton />
              </div>
              {profileChecked && !hasNetworkRecords && (
                <p className="text-sm text-muted-foreground" data-testid="student-empty-network-records">
                  Signed in, but this account has no records on {portalNetworkLabel}. If your wallet holds credentials on another network, switch the portal or wallet network.
                </p>
              )}
            </CardContent>
          </Card>
        )}

        {/* Find My Student Hash Section */}
        <Card className="mb-8">
          <CardHeader>
            <CardTitle className="flex items-center space-x-2">
              <Hash className="h-5 w-5" />
              <span>Find My Student Hash</span>
            </CardTitle>
            <CardDescription>
              Don't know your student hash? Enter your personal information to find it and share with your university.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label htmlFor="firstName">First Name *</Label>
                <Input
                  id="firstName"
                  placeholder="John"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="lastName">Last Name *</Label>
                <Input
                  id="lastName"
                  placeholder="Doe"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="dateOfBirth">Date of Birth *</Label>
                <Input
                  id="dateOfBirth"
                  type="date"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                />
              </div>
            </div>
            
            <div className="flex space-x-4">
              <Button 
                onClick={handleFindMyHash}
                disabled={isLookingUpHash || !firstName.trim() || !lastName.trim() || !dateOfBirth.trim()}
                className="min-w-[140px]"
              >
                {isLookingUpHash ? (
                  <>
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                    Searching...
                  </>
                ) : (
                  <>
                    <Hash className="h-4 w-4 mr-2" />
                    Find My Hash
                  </>
                )}
              </Button>
            </div>

            {foundHash && (
              <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h4 className="font-semibold text-green-800">Your Student Hash Found!</h4>
                    <p className="text-sm text-green-600 mt-1">Share this hash with your university for transcript access</p>
                    <code className="block mt-2 p-2 bg-green-100 rounded text-xs break-all">{foundHash}</code>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleCopyFoundHash}
                    className="ml-4"
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Badge Requests Section (off-chain requests in the app database) */}
        {isConnected && (
          <Card className="border-border mb-8" data-testid="my-badge-requests">
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <Award className="h-5 w-5" />
                <span>My Badge Requests</span>
              </CardTitle>
              <CardDescription>
                Badge requests filed for your connected wallet, with their status at your campus
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {needsMcWalletSignIn ? (
                <p className="text-sm text-muted-foreground" data-testid="mc-wallet-sign-in-needed">{MC_WALLET_SIGN_IN_MESSAGE}</p>
              ) : (
                myRequestsError && <p className="text-sm text-destructive" data-testid="my-requests-error">{myRequestsError}</p>
              )}
              {myRequests && myRequests.optedIn === false && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-sm text-amber-800" data-testid="opt-in-hint">
                  {optInHint(myRequests.mcTokenAsaId)}
                </div>
              )}
              {myRequests && !myRequests.linked && (
                <p className="text-sm text-muted-foreground" data-testid="not-linked">
                  This wallet is not linked to a student on any campus yet. Ask your campus to link your wallet.
                </p>
              )}
              {myRequests && myRequests.linked && myRequests.requests.length === 0 && (
                <p className="text-sm text-muted-foreground">No badge requests yet.</p>
              )}
              {myRequests && myRequests.requests.length > 0 && (
                <div className="space-y-4">
                  {myRequests.requests.map((request) => (
                    <div key={request.id} className="border rounded-lg p-4" data-testid="my-badge-request" data-stage={request.stage}>
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs break-all">{request.requestHash}</span>
                          <Badge variant={request.stage === "sealed" ? "default" : "secondary"} data-testid="my-request-stage">
                            {STUDENT_STAGE_LABEL[request.stage]}
                          </Badge>
                        </div>
                        <div className="text-sm text-muted-foreground space-y-1">
                          {request.campusName && <div>Campus: {request.campusName}</div>}
                          <div>Filed: {new Date(request.requestedAt).toLocaleDateString()}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Access Your Transcript */}
        <Card className="border-border mb-8">
          <CardHeader>
            <CardTitle className="flex items-center space-x-2">
              <Hash className="h-5 w-5" />
              <span>Access Your Transcript</span>
            </CardTitle>
            <CardDescription>
              Enter your unique student hash to view your academic record
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="studentHash">Your Student Hash *</Label>
              <div className="flex space-x-4">
                <div className="flex-1">
                  <Input
                    id="studentHash"
                    placeholder="WYD2NEUBGOYNUA3PGB6U3FXU2ETUDV57SWAIWBBISGI4JJWVO2SWKFKSNA"
                    value={studentHash}
                    onChange={(e) => setStudentHash(e.target.value)}
                  />
                </div>
                <Button 
                  variant="outline"
                  onClick={handleCopyHash}
                  disabled={!studentHash.trim()}
                >
                  <Copy className="h-4 w-4" />
                </Button>
                <Button 
                  onClick={handleViewTranscript}
                  disabled={isLoading || !studentHash.trim()}
                  className="min-w-[140px]"
                >
                  {isLoading ? (
                    <>
                      <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                      Loading...
                    </>
                  ) : (
                    <>
                      <Eye className="h-4 w-4 mr-2" />
                      View Transcript
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div className="bg-muted/30 p-4 rounded-lg">
              <h4 className="font-medium text-foreground mb-2">Don't have your student hash?</h4>
              <p className="text-sm text-muted-foreground">
                Your student hash is provided by your institution when you're first onboarded to the blockchain system. 
                Contact your college's registrar office if you need assistance finding your hash.
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Transcript Results */}
        {transcriptData && transcriptData.isValid && (
          <div className="space-y-6">
            {/* Academic Summary */}
            <Card className="border-border">
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="flex items-center space-x-2">
                    <GraduationCap className="h-5 w-5" />
                    <span>Academic Summary</span>
                  </CardTitle>
                  <CardDescription>
                    Verified academic record from blockchain
                  </CardDescription>
                </div>
                <Badge variant="default" className="bg-green-600">
                  Verified ✓
                </Badge>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <div className="space-y-2">
                    <div className="text-sm font-medium text-muted-foreground">GPA</div>
                    <div className="text-2xl font-bold text-foreground">{transcriptData.gpa}</div>
                  </div>
                  <div className="space-y-2">
                    <div className="text-sm font-medium text-muted-foreground">Total Credits</div>
                    <div className="text-2xl font-bold text-foreground">{transcriptData.totalCredits}</div>
                  </div>
                  <div className="space-y-2">
                    <div className="text-sm font-medium text-muted-foreground">Courses Completed</div>
                    <div className="text-2xl font-bold text-foreground">{transcriptData.courses?.length || 0}</div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Course List */}
            {transcriptData.courses && transcriptData.courses.length > 0 && (
              <Card className="border-border">
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2">
                    <BookOpen className="h-5 w-5" />
                    <span>Course History</span>
                  </CardTitle>
                  <CardDescription>
                    Complete academic course record
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="space-y-4">
                    {transcriptData.courses.map((course, index) => (
                      <div key={index} className="border rounded-lg p-4 hover:bg-muted/50 transition-colors">
                        <div className="flex items-start justify-between">
                          <div className="space-y-2">
                            <div className="flex items-center space-x-2">
                              <h4 className="font-semibold text-foreground">{course.courseName}</h4>
                              <Badge variant={
                                course.grade === 'A' || course.grade === 'A+' ? 'default' :
                                course.grade === 'B' || course.grade === 'B+' || course.grade === 'B-' ? 'secondary' :
                                'outline'
                              }>
                                {course.grade}
                              </Badge>
                            </div>
                            <div className="text-sm text-muted-foreground space-y-1">
                              <div>Instructor: {course.instructor}</div>
                              <div>Department: {course.department}</div>
                              <div>Semester: {course.semester} {course.year}</div>
                              <div>Credits: {course.credits}</div>
                              <div>Completed: {new Date(course.completionDate).toLocaleDateString()}</div>
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-lg font-bold text-foreground">{course.gradePoints}</div>
                            <div className="text-xs text-muted-foreground">Grade Points</div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}

          </div>
        )}

        {/* Blockchain Transaction Details */}
        {isConnected && studentProfile && studentProfile.approvedBadges && studentProfile.approvedBadges.length > 0 && (
          <Card className="border-border mb-8">
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <Shield className="h-5 w-5" />
                <span>Blockchain Verification</span>
              </CardTitle>
              <CardDescription>
                Read-only view of badges recorded for your wallet earlier
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {studentProfile.approvedBadges.map((badge: any) => (
                  <div key={badge.badgeHash} className="border rounded-lg p-4">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h4 className="font-semibold">{badge.courseName}</h4>
                        <Badge variant="default" className="bg-green-600">
                          Verified ✓
                        </Badge>
                      </div>
                      
                      {badge.blockchainTxId && (
                        <div className="space-y-2">
                          <div className="text-sm font-medium text-muted-foreground">Transaction ID</div>
                          <div className="flex items-center space-x-2">
                            <code className="flex-1 p-2 bg-muted rounded text-xs font-mono break-all">
                              {badge.blockchainTxId}
                            </code>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => window.open(`https://lora.algokit.io/testnet/transaction/${badge.blockchainTxId}`, '_blank')}
                            >
                              <Eye className="h-4 w-4 mr-1" />
                              View on Lora
                            </Button>
                          </div>
                        </div>
                      )}
                      
                      <div className="text-xs text-muted-foreground">
                        Issued: {new Date(badge.issueDate).toLocaleDateString()}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Badge Request Section */}
        {isConnected && (
          <Card className="border-border mb-8">
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <Award className="h-5 w-5" />
                <span>Request New Badge</span>
              </CardTitle>
              <CardDescription>
                File a badge request for your connected wallet
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {myRequests && myRequests.campuses.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor="requestCampus">Campus *</Label>
                  <select
                    id="requestCampus"
                    aria-label="Campus"
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    value={requestCampusId}
                    onChange={(e) => setRequestCampusId(e.target.value)}
                  >
                    <option value="">Select your campus</option>
                    {myRequests.campuses.map((c) => (
                      <option key={c.campusId} value={c.campusId}>
                        {c.campusName}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {justFiled && (
                <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-sm text-green-800" data-testid="request-filed">
                  Request filed. Pending campus verification of your identity and wallet.
                </div>
              )}

              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                <div className="flex items-start space-x-2">
                  <Award className="h-5 w-5 text-blue-600 mt-0.5" />
                  <div>
                    <h4 className="font-medium text-blue-800 mb-1">Badge Request Process</h4>
                    <p className="text-sm text-blue-700">
                      Your badge request is recorded for your campus, which verifies your identity and wallet
                      before approving it. After approval, the campus Treasury sends 1 mC Token (ASA 773957514) to your
                      wallet and seals it; that sealed unit is your metaBADGE. Your wallet must be opted in to mC Token.
                    </p>
                  </div>
                </div>
              </div>

              <Button 
                onClick={handleRequestBadge}
                disabled={
                  isRequestingBadge ||
                  !canFileStudentRequest(myRequests) ||
                  (!!myRequests && myRequests.campuses.length > 1 && !requestCampusId)
                }
                className="w-full"
              >
                {isRequestingBadge ? (
                  <>
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                    Submitting Request...
                  </>
                ) : (
                  <>
                    <Award className="h-4 w-4 mr-2" />
                    Submit Badge Request
                  </>
                )}
              </Button>
            </CardContent>
          </Card>
        )}

      </div>
    </div>
  )
}
